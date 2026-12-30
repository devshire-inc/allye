/**
 * ALY-36.2 — characterization pins for SmartMemoryService save/search
 * degrade behaviour, AS IT BEHAVES TODAY (base develop @ 96dce50).
 *
 * These tests are a regression baseline, not a statement of desired
 * behaviour. Several pins encode behaviour that ALY-36 deliberately changes
 * (AC-07, AC-08, AC-11, AC-12, AC-15, AC-19, AC-25, AC-27, AC-28). A slice
 * that changes a pinned path must update the matching `[pin:...]` test and
 * name the pin and the AC it implements in its report.
 *
 * Wiring: the REAL ConflictResolverService runs (Gemini SDK mocked at module
 * level), so the LLM-output validation and the deterministic fallback are
 * exercised end to end through save(). Everything else is mocked at the
 * provider boundary, mirroring smart-memory.service.spec.ts.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service';
import { PrismaService } from '../../../../database/prisma.service';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service';
import {
  EmbeddingsRepository,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { GeminiRateLimitError } from '../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service';
import { LLM_PORT, LlmError } from '../../../../modules/llm/ports/llm.port';
import { createFakeLlmPort, queueLlmText } from '../../../mocks';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service';

// ALY-37.3 (AC-20): the real ConflictResolverService runs against a fake LlmPort;
// no provider SDK is mocked by path.
const llmPort = createFakeLlmPort();

function llmReturns(obj: unknown) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  queueLlmText(llmPort, text);
}

/**
 * ALY-36.8: UPDATE goes through updateAggregatedLocked. This double lets the
 * pins keep driving the row via `getOwned` (the locked row) and observing the
 * write via `updateAggregated` (the guarded write); the compute callback is the
 * real one from the service.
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
    // ALY-36.11: mirrors the repository: the pre-lock vector is stored only if it was
    // embedded for exactly the text the locked row produced.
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

const createMockMemoriesRepository = () => {
  const repo = {
  createUnlessExactDuplicate: jest.fn(),
  getOwned: jest.fn(),
  getOwnedEmbeddingState: jest.fn().mockResolvedValue(null),
  updateAggregated: jest.fn(),
  updateAggregatedLocked: jest.fn(),
  invalidate: jest.fn().mockResolvedValue(1),
  list: jest.fn().mockResolvedValue([]),
  // ALY-36.4: every search hit is re-checked through hydration, so the default
  // echoes the ids as visible rows authored by the caller.
  findManyByIdsScoped: jest
    .fn()
    .mockImplementation(async (ids: string[], userId: string) =>
      ids.map((id) => ({ id, user_id: userId })),
    ),
  };
  repo.updateAggregatedLocked.mockImplementation(lockedUpdateDouble(repo));
  return repo;
};

describe('SmartMemoryService characterization (ALY-36.2)', () => {
  let service: SmartMemoryService;
  let resolver: ConflictResolverService;
  let memoriesRepo: ReturnType<typeof createMockMemoriesRepository>;
  let relationsRepo: { createMany: jest.Mock; findNeighborsForMemories: jest.Mock };
  let classifier: { classifyAndLink: jest.Mock };
  let prisma: { $transaction: jest.Mock };
  let embeddingsService: { generateDocumentEmbedding: jest.Mock; embedQuery: jest.Mock; formatEmbeddingForPg: jest.Mock };
  let embeddingsRepo: {
    searchSimilarMemories: jest.Mock;
    updateMemoryEmbedding: jest.Mock;
    searchMemoriesLight: jest.Mock;
    searchMemoriesFts: jest.Mock;
  };
  let skillLinkService: { autoLinkSkills: jest.Mock };

  const userId = 'user-1';
  const ctx = {
    userId,
    activeTeamId: 'team-1' as string | null,
    tenantId: 'tenant-1',
    teamIds: ['team-1'],
  };
  const dto = {
    title: 'New title',
    content: 'new saver text',
    tags: ['tag-new'],
    sector: 'knowledge',
  };
  const candidate = (over: Partial<{ id: string; title: string; content: string; similarity: number }> = {}) => ({
    id: 'mem-target',
    title: 'Existing title',
    content: 'existing content',
    similarity: 0.8,
    ...over,
  });
  const createdRow = {
    id: 'mem-new',
    title: dto.title,
    tags: dto.tags,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
  };
  const existingRow = (content: string) => ({
    id: 'mem-target',
    title: 'Existing title',
    content,
    tags: ['tag-old'],
    sector: 'knowledge',
    scope: 'team',
    created_at: new Date('2025-12-01T00:00:00Z'),
  });
  // Mirrors the header appendDatedUpdate writes today: "\n\n---\n**Update (YYYY-MM-DD)**: "
  const HEADER_LEN = '\n\n---\n**Update (2026-01-01)**: '.length;
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const datedAppendRe = (oldContent: string, added: string) =>
    new RegExp(
      `^${escapeRe(oldContent)}\\n\\n---\\n\\*\\*Update \\(\\d{4}-\\d{2}-\\d{2}\\)\\*\\*: ${escapeRe(added)}$`,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    llmPort.generateJson.mockReset();
    memoriesRepo = createMockMemoriesRepository();
    memoriesRepo.createUnlessExactDuplicate.mockImplementation(async (u: string, data: any, _vector?: unknown, _teams?: unknown, opts?: any) => {
      // ALY-342 AC-22, as the real one: a replacement is a step of the insert transaction, and undoes it when it fails.
      if (opts?.replace) {
        return prisma.$transaction(async (tx: unknown) => {
          const replaced = (await memoriesRepo.invalidate(tx, u, data.tenant_id, opts.replace.targetId, 'mem-new')) === 1;
          const memory = createdRow;
          await opts.replace.afterInsert(tx, memory.id, replaced);
          return { memory, deduplicated: false };
        });
      }
      return { memory: createdRow, deduplicated: false };
    });
    relationsRepo = {
      createMany: jest.fn().mockResolvedValue(1),
      findNeighborsForMemories: jest.fn().mockResolvedValue([]),
    };
    classifier = { classifyAndLink: jest.fn().mockResolvedValue([]) };
    prisma = {
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({ __tx: true })),
    };
    embeddingsService = {
      generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1, 0.2]),
      // AC-24: search embeds through embedQuery, which today uses the document
      // task type; the double delegates so the search pins keep their meaning.
      embedQuery: jest.fn((text: string): Promise<number[]> => embeddingsService.generateDocumentEmbedding(text)),
      formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1,0.2]'),
    };
    embeddingsRepo = {
      searchSimilarMemories: jest.fn().mockResolvedValue([]),
      updateMemoryEmbedding: jest.fn().mockResolvedValue(1),
      searchMemoriesLight: jest.fn().mockResolvedValue([]),
      searchMemoriesFts: jest.fn().mockResolvedValue([]),
    };
    skillLinkService = { autoLinkSkills: jest.fn().mockResolvedValue(0) };
  });

  /** llm=true: the port answers (queued per test); false: it has no key and raises ConfigError, so only the fallback runs. */
  let accessQueue: { record: jest.Mock };

  async function createService({ llm }: { llm: boolean }) {
    accessQueue = { record: jest.fn() };
    if (!llm) {
      llmPort.generateJson.mockRejectedValue(
        new LlmError('ConfigError', { reason: 'missing_api_key' }),
      );
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        ConflictResolverService,
        { provide: LLM_PORT, useValue: llmPort },
        { provide: MemoriesRepository, useValue: memoriesRepo },
        { provide: MemoryRelationsRepository, useValue: relationsRepo },
        { provide: RelationClassifierService, useValue: classifier },
        { provide: PrismaService, useValue: prisma },
        { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
        { provide: EmbeddingsService, useValue: embeddingsService },
        { provide: EmbeddingsRepository, useValue: embeddingsRepo },
        { provide: MemorySkillLinkService, useValue: skillLinkService },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: RerankerService, useValue: { rerank: jest.fn() } },
        { provide: MemoryAccessQueueService, useValue: accessQueue },
      ],
    }).compile();
    service = module.get(SmartMemoryService);
    resolver = module.get(ConflictResolverService);
  }

  const expectCreatedWithoutMutatingTarget = (result: { action: string; memoryId?: string }) => {
    expect(result.action).toBe('created');
    expect(result.memoryId).toBe('mem-new');
    expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledTimes(1);
    expect(memoriesRepo.updateAggregated).not.toHaveBeenCalled();
    expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
  };

  // ---------------------------------------------------------------------
  // AC-08: invalid LLM output -> ADD (today's validation surface)
  // ---------------------------------------------------------------------
  describe('save(): LLM output validation', () => {
    beforeEach(() => {
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      // A wrongly accepted UPDATE must really mutate here (not degrade to ADD
      // because the target cannot be loaded), so these pins catch a loosened
      // validation.
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      memoriesRepo.updateAggregated.mockResolvedValue({
        title: 'Existing title',
        tags: ['tag-old', 'tag-new'],
        updated_at: new Date('2026-01-02T00:00:00Z'),
      });
    });

    it('[pin:llm-unknown-action-adds] an unknown action degrades to ADD', async () => {
      await createService({ llm: true });
      llmReturns({ action: 'MERGE', targetMemoryId: 'mem-target', confidence: 0.95 });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('[pin:llm-not-in-candidates-adds] a target outside the candidates degrades to ADD', async () => {
      await createService({ llm: true });
      llmReturns({ action: 'UPDATE', targetMemoryId: 'mem-foreign', confidence: 0.95 });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('[pin:llm-not-in-candidates-adds] a SUPERSEDE on a foreign id degrades to ADD without invalidation', async () => {
      await createService({ llm: true });
      llmReturns({ action: 'SUPERSEDE', targetMemoryId: 'mem-foreign', confidence: 0.95 });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('[pin:llm-low-confidence-adds] confidence below 0.7 degrades to ADD', async () => {
      await createService({ llm: true });
      llmReturns({ action: 'UPDATE', targetMemoryId: 'mem-target', confidence: 0.69 });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('[pin:llm-low-confidence-adds] a SUPERSEDE below 0.7 degrades to ADD without invalidation', async () => {
      await createService({ llm: true });
      llmReturns({ action: 'SUPERSEDE', targetMemoryId: 'mem-target', confidence: 0.69 });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(relationsRepo.createMany).not.toHaveBeenCalled();
    });

    it('[pin:llm-non-number-confidence-adds] a non-number confidence counts as 0 and degrades to ADD', async () => {
      await createService({ llm: true });
      llmReturns({ action: 'UPDATE', targetMemoryId: 'mem-target', confidence: '0.95' });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('[pin:llm-unparseable-output-falls-back] non-JSON output goes to the deterministic fallback (ADD below 0.9)', async () => {
      await createService({ llm: true });
      llmReturns('I think you should UPDATE mem-target');

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('[pin:llm-unparseable-output-falls-back] the fallback really runs: at 0.98 it ADDs for different content (flipped by ALY-36.12, AC-19: NOOP needs identical content)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'completely different text', similarity: 0.98 }),
      ]);
      llmReturns('{"action": "UPDATE", "targetMemoryId": ');
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });

      const result = await service.save(ctx, dto as any);

      // The fallback did run (the candidate was judged) but its similarity-only NOOP is gone.
      expectCreatedWithoutMutatingTarget(result);
      expect(llmPort.generateJson).toHaveBeenCalledTimes(1);
    });

    // AC-08 (ALY-36.9): these three pins flipped. The strict schema rejects the
    // output, the save degrades to ADD and the target is never touched.
    it('[pin:llm-confidence-above-one-accepted] a confidence above 1 is invalid_output: the save is a plain ADD and the target is untouched (AC-08)', async () => {
      await createService({ llm: true });
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      llmReturns({ action: 'UPDATE', targetMemoryId: 'mem-target', confidence: 1.5 });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
      expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('"reason":"invalid_output"');
    });

    it('[pin:llm-unknown-keys-accepted] an unknown key (or an addendum) is invalid_output: ADD, never an UPDATE (AC-08/D-11)', async () => {
      await createService({ llm: true });
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      llmReturns({
        action: 'UPDATE',
        targetMemoryId: 'mem-target',
        confidence: 0.9,
        addendum: 'llm-authored addendum',
        foo: 'bar',
      });

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
    });

    it('[pin:llm-oversize-merged-content-dropped] any mergedContent/mergedTitle, oversize or not, is invalid_output: ADD (AC-08/D-11)', async () => {
      await createService({ llm: true });
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      llmReturns({
        action: 'UPDATE',
        targetMemoryId: 'mem-target',
        confidence: 0.9,
        mergedContent: 'x'.repeat(10001),
        mergedTitle: 't'.repeat(201),
      });
      const logSpy = jest.spyOn((service as any).logger, 'log');
      const warnSpy = jest.spyOn((resolver as any).logger, 'warn');

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
      const logged = [...logSpy.mock.calls, ...warnSpy.mock.calls].map((c) => String(c[0])).join('\n');
      expect(logged).toContain('invalid_output');
      expect(logged).not.toContain('xxxxxxxxxx');
    });

    it('AC-07: a fallback NOOP toward a teammate team memory becomes a NEW memory (reason target_not_owned)', async () => {
      await createService({ llm: false });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'completely different text', similarity: 0.98 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(null);
      const logSpy = jest.spyOn((service as any).logger, 'log');

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('"reason":"target_not_owned"');
    });

    it('[pin:resolver-throws-adds] a resolver that throws degrades the save to ADD', async () => {
      await createService({ llm: true });
      jest.spyOn(resolver, 'resolve').mockRejectedValue(new Error('boom'));

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('[pin:resolver-skipped-without-candidates] no candidates means no LLM call and a plain ADD', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);

      const result = await service.save(ctx, dto as any);

      expect(llmPort.generateJson).not.toHaveBeenCalled();
      expectCreatedWithoutMutatingTarget(result);
      expect(result.reason).toBe('No similar memories found');
    });
  });

  // ---------------------------------------------------------------------
  // AC-35 (ALY-36.12): contained_noop comes BEFORE the resolver, without the LLM
  // ---------------------------------------------------------------------
  describe('save(): contained_noop (AC-35)', () => {
    const ownedFull = (content: string, tags: string[] = ['tag-old', 'tag-new']) => ({ ...existingRow(content), tags, user_id: userId });
    const updated = (base: string, added: string) => `${base}\n\n---\n**Update (2026-01-01)**: ${added}`;

    it('a retry whose text is already in the saver\'s own candidate is noop with reason=contained_noop, the resolver is never called and no row is written', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Some base text. new saver text.', similarity: 0.8 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('Some base text. new saver text.'));
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });
      const log = jest.spyOn((service as any).logger, 'log');

      const result = await service.save(ctx, dto as any);

      expect(result).toEqual(expect.objectContaining({ action: 'noop', memoryId: 'mem-target' }));
      expect(llmPort.generateJson).not.toHaveBeenCalled();
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
      expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('"reason":"contained_noop"');
    });

    it('a retry after an UPDATE: the appended dated section sits past the 500-char snippet, so the FULL owned content is read and the retry is noop (resolver forced to ADD)', async () => {
      await createService({ llm: true });
      const base = 'b'.repeat(900);
      const full = updated(base, dto.content);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { ...candidate({ content: full.slice(0, 500), similarity: 0.85 }), content_length: full.length },
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull(full));
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('noop');
      expect(result.memoryId).toBe('mem-target');
      expect(memoriesRepo.getOwned).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target', { withContent: true });
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    it('A, B, A again is NOT contained: the last section is B, so the save goes on to the resolver', async () => {
      await createService({ llm: true });
      const full = updated(updated('x'.repeat(900), 'second addendum words'), 'third addendum words');
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { ...candidate({ content: full.slice(0, 500), similarity: 0.85 }), content_length: full.length },
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull(full));
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, { ...dto, content: 'second addendum words' } as any);

      expect(result.action).toBe('created');
      expect(llmPort.generateJson).toHaveBeenCalledTimes(1);
    });

    it('a candidate that is not the saver\'s (teammate team row) never yields a contained noop', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { ...candidate({ content: 'Some base text. new saver text.', similarity: 0.8 }), scope: 'team' },
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'mem-target', user_id: 'someone-else' }]);
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('created');
    });

    it('a candidate the ownership read rejects (gone / not the saver\'s) is not a contained noop', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Some base text. new saver text.', similarity: 0.8 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(null);
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('created');
    });

    it('a short addendum ("Redis") is not substantial: it is not swallowed by a long base that mentions it', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'We run Redis in production for sessions.', similarity: 0.8 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('We run Redis in production for sessions.'));
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, { ...dto, content: 'Redis' } as any);

      expect(result.action).toBe('created');
    });

    it('only the top 3 own candidates are checked (bounded reads)', async () => {
      await createService({ llm: false });
      const many = Array.from({ length: 6 }, (_, i) =>
        ({ ...candidate({ id: `mem-${i}`, content: 'z'.repeat(10) + i, similarity: 0.8 - i / 100 }), content_length: 5000 }),
      );
      embeddingsRepo.searchSimilarMemories.mockResolvedValue(many);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('unrelated'));

      await service.save(ctx, dto as any);

      expect(memoriesRepo.getOwned).toHaveBeenCalledTimes(3);
    });

    // The text equals the WHOLE candidate -> not a contained noop; the twin decides.
    it('AC-17/a text equal to the whole candidate is not swallowed by the contained check (the twin probe and the resolver decide)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'new saver text', similarity: 0.99 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('new saver text', ['tag-new']));
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, { ...dto, tags: ['tag-new', 'extra'] } as any);

      expect(result.action).toBe('created');
      expect(llmPort.generateJson).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledTimes(1);
    });

    // An addendum-shaped contained text with a tag the row lacks is new information.
    it('AC-17/a contained addendum that carries a tag the row lacks is not swallowed', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Some base text. new saver text.', similarity: 0.8 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('Some base text. new saver text.', ['tag-old']));
      llmReturns({ action: 'ADD', targetMemoryId: null, confidence: 0.99, reason: 'x' });

      const result = await service.save(ctx, dto as any); // dto.tags = ['tag-new']

      expect(result.action).toBe('created');
    });

    it('AC-35/a contained addendum whose tags are a subset of the row\'s (any order, padding) is still the retry noop', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Some base text. new saver text.', similarity: 0.8 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('Some base text. new saver text.', ['b', 'a', 'c']));

      const result = await service.save(ctx, { ...dto, tags: [' c', 'a '] } as any);

      expect(result.action).toBe('noop');
    });

    it('D-21: a contained noop repairs the saver\'s own row when its vector is missing', async () => {
      await createService({ llm: false });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Some base text. new saver text.', similarity: 0.8 }),
      ]);
      memoriesRepo.getOwned.mockResolvedValue(ownedFull('Some base text. new saver text.'));
      memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({
        embedding_missing: true,
        title: 'Existing title',
        content: 'Some base text. new saver text.',
      });

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('noop');
      expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(
        userId, 'tenant-1',
        'mem-target',
        expect.objectContaining({ onlyIfMissing: true }),
      );
    });
  });

  // ---------------------------------------------------------------------
  // ALY-36.11 hand-off: resolver NOOP toward an own row repairs its vector
  // ---------------------------------------------------------------------
  describe('save(): resolver NOOP toward an own row (D-21 repair)', () => {
    it('repairs the own target\'s NULL embedding with the actor-guarded conditional write; the answer stays noop', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ similarity: 0.8 })]);
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({
        embedding_missing: true,
        title: 'Existing title',
        content: 'existing content',
      });
      llmReturns({ action: 'NOOP', targetMemoryId: 'mem-target', confidence: 0.95, reason: 'dup' });

      const result = await service.save(ctx, dto as any);

      expect(result).toEqual(expect.objectContaining({ action: 'noop', memoryId: 'mem-target' }));
      expect(memoriesRepo.getOwnedEmbeddingState).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target');
      expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target', {
        embedding: [0.1, 0.2],
        model: 'gemini-embedding-001',
        expectedContentHash: embeddedTextHash('Existing title', 'existing content'),
        onlyIfMissing: true,
      });
    });

    it('an own target that already has its vector is not touched', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ similarity: 0.8 })]);
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({ embedding_missing: false, title: 't', content: 'c' });
      llmReturns({ action: 'NOOP', targetMemoryId: 'mem-target', confidence: 0.95, reason: 'dup' });

      await service.save(ctx, dto as any);

      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
    });

    it('a non-owned NOOP target is never repaired (it degrades to ADD)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ similarity: 0.8 })]);
      memoriesRepo.getOwned.mockResolvedValue(null);
      llmReturns({ action: 'NOOP', targetMemoryId: 'mem-target', confidence: 0.95, reason: 'dup' });

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('created');
      expect(memoriesRepo.getOwnedEmbeddingState).not.toHaveBeenCalled();
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------
  // LLM unavailable: deterministic fallback
  // ---------------------------------------------------------------------
  describe('save(): LLM unavailable fallback', () => {
    it('[pin:fallback-noop-at-097-unconditional] at similarity >= 0.97 the fallback ADDs when the content is different (flipped by ALY-36.12, AC-19)', async () => {
      await createService({ llm: false });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'completely different text', similarity: 0.97 }),
      ]);

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('AC-19: at similarity >= 0.97 the fallback NOOPs only when the normalized content is IDENTICAL (NFKC, trim, whitespace), with reason fallback_noop_identical', async () => {
      await createService({ llm: false });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      // One word: too short for the contained check, so the fallback decides.
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: '  ＲＥＤＩＳ \n', similarity: 0.99 }),
      ]);
      const log = jest.spyOn((service as any).logger, 'log');

      const result = await service.save(ctx, { ...dto, content: 'REDIS' } as any);

      expect(result).toEqual(expect.objectContaining({ action: 'noop', memoryId: 'mem-target' }));
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('"reason":"fallback_noop_identical"');
    });

    it('AC-19: a near-identical (not equal) text at 0.99 is ADD, even when one extra word differs', async () => {
      await createService({ llm: false });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Redis', similarity: 0.99 }),
      ]);

      const result = await service.save(ctx, { ...dto, content: 'Redis cluster' } as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('AC-19: a truncated top candidate is compared on its FULL content (owned read with content)', async () => {
      await createService({ llm: false });
      const full = 'Redis '.repeat(200).trim();
      memoriesRepo.getOwned.mockResolvedValue({ ...existingRow(full), user_id: userId });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { ...candidate({ content: full.slice(0, 500), similarity: 0.99 }), content_length: full.length },
      ]);

      // The snippet differs from the new text; the full content equals it.
      const result = await service.save(ctx, { ...dto, content: full } as any);

      expect(result.action).toBe('noop');
      expect(memoriesRepo.getOwned).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target', { withContent: true });
    });

    it('AC-19: the fallback never answers NOOP toward a non-owned candidate, identical or not', async () => {
      await createService({ llm: false });
      memoriesRepo.getOwned.mockResolvedValue(null);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Redis', similarity: 0.99 }),
      ]);

      const result = await service.save(ctx, { ...dto, content: 'Redis' } as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('[pin:fallback-noop-substring-at-090] at similarity >= 0.9 a candidate containing the new content (case/space-folded) is NOOP', async () => {
      await createService({ llm: false });
      // ALY-36.9 (AC-07): a NOOP is only valid toward a memory the saver authored.
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'Prefix  NEW SAVER   text suffix', similarity: 0.9 }),
      ]);

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('noop');
      expect(result.memoryId).toBe('mem-target');
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    it('[pin:fallback-add-below-ceiling] below 0.97 with non-contained content the fallback ADDs', async () => {
      await createService({ llm: false });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'completely different text', similarity: 0.969 }),
      ]);

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('[pin:fallback-never-mutates] the fallback never produces UPDATE or SUPERSEDE', async () => {
      await createService({ llm: false });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ similarity: 0.8 })]);

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('[pin:llm-error-uses-fallback] an LLM error uses the fallback; at 0.98 with different content it ADDs (flipped by ALY-36.12, AC-19)', async () => {
      await createService({ llm: true });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-target', user_id: userId });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ content: 'completely different text', similarity: 0.98 }),
      ]);
      llmPort.generateJson.mockRejectedValueOnce(new Error('upstream 500'));

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('[pin:limiter-429-falls-back] a provider rate limit (RateLimited, status 429) falls back and the save ADDs', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ similarity: 0.8 })]);
      llmPort.generateJson.mockRejectedValueOnce(new LlmError('RateLimited', { httpStatus: 429 }));

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('[pin:limiter-429-falls-back] a local limiter rejection (RateLimited with retryAfterMs) falls back to ADD', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ similarity: 0.8 })]);
      llmPort.generateJson.mockRejectedValueOnce(new LlmError('RateLimited', { retryAfterMs: 1000 }));

      const result = await service.save(ctx, dto as any);

      expect(llmPort.generateJson).toHaveBeenCalledTimes(1);
      expectCreatedWithoutMutatingTarget(result);
    });
  });

  // ---------------------------------------------------------------------
  // UPDATE: LLM merge, truncation and cap
  // ---------------------------------------------------------------------
  describe('save(): UPDATE merge path', () => {
    const updateDecision = (over: Record<string, unknown> = {}) => ({
      action: 'UPDATE',
      targetMemoryId: 'mem-target',
      confidence: 0.9,
      ...over,
    });

    beforeEach(() => {
      memoriesRepo.updateAggregated.mockImplementation(
        async (_u: string, _id: string, data: { title?: string; tags: string[] }) => ({
          title: data.title ?? 'Existing title',
          tags: data.tags,
          updated_at: new Date('2026-01-02T00:00:00Z'),
        }),
      );
    });

    // FLIPPED by ALY-36.7 (D-11, AC-11): the LLM never authors stored text. The server stores the
    // existing FULL content plus the saver's own text in a dated section and keeps the existing title.
    it('[pin:update-trusts-llm-merge] the LLM mergedContent and mergedTitle are ignored: the server appends the saver text and keeps the existing title (D-11)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      // ALY-36.8: the fresh full-content read now happens under the row lock.
      expect(memoriesRepo.updateAggregatedLocked).toHaveBeenCalledWith(
        userId, 'tenant-1',
        'mem-target',
        expect.any(Function),
        expect.objectContaining({ vector: expect.objectContaining({ model: 'gemini-embedding-001' }) }),
      );
      expect(memoriesRepo.updateAggregated).toHaveBeenCalledTimes(1);
      const payload = memoriesRepo.updateAggregated.mock.calls[0];
      expect(payload.slice(0, 2)).toEqual([userId, 'mem-target']);
      expect(payload[2].content).toMatch(datedAppendRe('existing content', dto.content));
      expect(payload[2].content).not.toContain('LLM authored body');
      expect(payload[2]).not.toHaveProperty('title');
      expect(payload[2].tags).toEqual(['tag-old', 'tag-new']);
      expect(result).toEqual(
        expect.objectContaining({
          action: 'updated',
          memoryId: 'mem-target',
          title: 'Existing title',
          tags: ['tag-old', 'tag-new'],
          sector: 'knowledge',
          scope: 'team',
          links: [],
        }),
      );
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    // FLIPPED by ALY-36.11 (AC-15/AC-18): the merged text is embedded BEFORE the lock (no provider
    // call inside it) and the vector is written by the locked UPDATE itself, in the same statement
    // as the content: there is no separate vector write after the commit.
    it('[pin:update-reembeds-and-autolinks] the merged text is embedded BEFORE the lock, the vector rides in the locked UPDATE (no separate write) and skills are auto-linked (AC-15/AC-18)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      llmReturns(updateDecision());

      await service.save(ctx, dto as any);

      const mergedText = /^Existing title\n\nexisting content\n\n---\n\*\*Update \(\d{4}-\d{2}-\d{2}\)\*\*: new saver text$/;
      expect(embeddingsService.generateDocumentEmbedding).toHaveBeenNthCalledWith(2, expect.stringMatching(mergedText), expect.objectContaining({ timeoutMs: 8000 }));
      const [, , , , opts] = memoriesRepo.updateAggregatedLocked.mock.calls[0];
      const mergedContent = memoriesRepo.updateAggregated.mock.calls[0][2].content;
      expect(opts.vector).toEqual({
        embedding: [0.1, 0.2],
        model: 'gemini-embedding-001',
        textHash: embeddedTextHash('Existing title', mergedContent),
      });
      // Embedded before the lock was taken.
      expect(embeddingsService.generateDocumentEmbedding.mock.invocationCallOrder[1]).toBeLessThan(
        memoriesRepo.updateAggregatedLocked.mock.invocationCallOrder[0],
      );
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      expect(skillLinkService.autoLinkSkills).toHaveBeenCalledWith(
        { userId, tenantId: 'tenant-1', teamIds: ['team-1'] },
        'mem-target',
        ['tag-old', 'tag-new'],
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    // FLIPPED by ALY-36.11 (AC-15): a failure to embed the merge is a 503 and NOTHING is written
    // (it used to leave a stale vector and still answer `updated`).
    it('[pin:update-reembed-failure-still-updated] a failure to embed the merge before the lock is 503 EMBEDDING_UNAVAILABLE and writes nothing (AC-15)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      embeddingsService.generateDocumentEmbedding
        .mockResolvedValueOnce([0.1, 0.2])
        .mockRejectedValueOnce(new Error('embedding down'));
      llmReturns(updateDecision());

      const err = await service.save(ctx, dto as any).catch((e) => e);

      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toEqual({ code: 'EMBEDDING_UNAVAILABLE', message: 'memories.embedding_unavailable' });
      expect(JSON.stringify(err.getResponse())).not.toContain('embedding down');
      expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
      expect(memoriesRepo.updateAggregated).not.toHaveBeenCalled();
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
    });

    describe('D-21: a retry that lands on the saver\'s own row with NO vector repairs it (contained noop)', () => {
      const missing = { title: 'Existing title', content: 'existing content', embedding_missing: true };
      const containedSetup = async () => {
        await createService({ llm: true });
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
        // The row already contains the saver's text -> contained noop.
        memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content new saver text'));
        llmReturns(updateDecision());
      };

      it('contained noop: embeds the target\'s exact text and repairs with actor + hash + onlyIfMissing; the answer stays noop', async () => {
        await containedSetup();
        memoriesRepo.getOwnedEmbeddingState.mockResolvedValue(missing);
        embeddingsService.generateDocumentEmbedding.mockResolvedValueOnce([0.1, 0.2]).mockResolvedValueOnce([0.7, 0.7]);

        const result = await service.save(ctx, dto as any);

        expect(result.action).toBe('noop');
        expect(memoriesRepo.getOwnedEmbeddingState).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target');
        expect(embeddingsService.generateDocumentEmbedding).toHaveBeenLastCalledWith('Existing title\n\nexisting content');
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target', {
          embedding: [0.7, 0.7],
          model: 'gemini-embedding-001',
          expectedContentHash: embeddedTextHash('Existing title', 'existing content'),
          onlyIfMissing: true,
        });
      });

      it('a target that already has its vector is untouched (no provider call, no write)', async () => {
        await containedSetup();
        memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({ ...missing, embedding_missing: false });

        await service.save(ctx, dto as any);

        expect(embeddingsService.generateDocumentEmbedding).toHaveBeenCalledTimes(1); // save() only
        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      });

      it('a row that is not the saver\'s (no owned state) is never repaired', async () => {
        await containedSetup();
        memoriesRepo.getOwnedEmbeddingState.mockResolvedValue(null);

        await service.save(ctx, dto as any);

        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      });

      it('a failing repair is 503 EMBEDDING_UNAVAILABLE', async () => {
        await containedSetup();
        memoriesRepo.getOwnedEmbeddingState.mockResolvedValue(missing);
        embeddingsService.generateDocumentEmbedding
          .mockResolvedValueOnce([0.1, 0.2])
          .mockRejectedValueOnce(new Error('embedding down'));

        const err = await service.save(ctx, dto as any).catch((e) => e);

        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect(err.getResponse()).toEqual({ code: 'EMBEDDING_UNAVAILABLE', message: 'memories.embedding_unavailable' });
      });
    });

    describe('D-21: a concurrent writer changed the base between the pre-lock read and the lock', () => {
      const changedBase = () =>
        // 1st read: the unlocked pre-lock read; 2nd read: the locked row (already merged by another writer).
        memoriesRepo.getOwned
          .mockResolvedValueOnce(existingRow('existing content'))
          .mockResolvedValue(existingRow('existing content plus a concurrent addendum'));

      it('the pre-lock vector is NOT stored (hash differs): the final content is embedded after the commit and repaired conditionally (embedding IS NULL + hash)', async () => {
        await createService({ llm: true });
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
        changedBase();
        embeddingsService.generateDocumentEmbedding
          .mockResolvedValueOnce([0.1, 0.2]) // save()
          .mockResolvedValueOnce([0.3, 0.3]) // pre-lock merge (stale by the time of the lock)
          .mockResolvedValueOnce([0.9, 0.9]); // post-commit, for the FINAL content
        llmReturns(updateDecision());

        const result = await service.save(ctx, dto as any);

        expect(result.action).toBe('updated');
        const finalContent = memoriesRepo.updateAggregated.mock.calls[0][2].content;
        expect(finalContent).toContain('a concurrent addendum');
        expect(embeddingsService.generateDocumentEmbedding).toHaveBeenNthCalledWith(3, `Existing title\n\n${finalContent}`, expect.objectContaining({ timeoutMs: 8000 }));
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledTimes(1);
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-target', {
          embedding: [0.9, 0.9],
          model: 'gemini-embedding-001',
          expectedContentHash: embeddedTextHash('Existing title', finalContent),
          onlyIfMissing: true,
        });
        // The stale vector [0.3, 0.3] is never written anywhere.
        expect(JSON.stringify(embeddingsRepo.updateMemoryEmbedding.mock.calls)).not.toContain('0.3');
      });

      it('a failure of the post-commit repair is 503 (the row holds NULL, never a stale vector)', async () => {
        await createService({ llm: true });
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
        changedBase();
        embeddingsService.generateDocumentEmbedding
          .mockResolvedValueOnce([0.1, 0.2])
          .mockResolvedValueOnce([0.3, 0.3])
          .mockRejectedValueOnce(new Error('embedding down again'));
        llmReturns(updateDecision());

        const err = await service.save(ctx, dto as any).catch((e) => e);

        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      });
    });

    // FLIPPED by ALY-36.7 (AC-11): the flag now comes from the REAL length (content_length), and the
    // UPDATE keeps the 6000-char memory's tail instead of trusting a merge made from a 500-char view.
    it('[pin:update-truncation-flag-from-candidate-length] a 500-char snippet of a 6000-char memory is truncated by its real length: the UPDATE keeps the full content and ignores the LLM merge (AC-11)', async () => {
      await createService({ llm: true });
      const fullContent = 'H'.repeat(500) + 'T'.repeat(5500);
      // The real searchSimilarMemories returns LEFT(content, 500) plus char_length(content).
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { ...candidate({ content: fullContent.slice(0, 500) }), content_length: 6000 },
      ]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow(fullContent));
      llmReturns(updateDecision());

      await service.save(ctx, dto as any);

      const payload = memoriesRepo.updateAggregated.mock.calls[0][2];
      expect(payload.content).toMatch(datedAppendRe(fullContent, dto.content));
      expect(payload.content).toContain('T'.repeat(5500));
      expect(payload.content).not.toContain('head only merge');
    });

    // FLIPPED by ALY-36.7 (D-11, AC-11): the title is no longer the LLM's.
    it('[pin:update-truncated-appends-dated] a candidate over the 4000-char prompt view appends a dated section and keeps the EXISTING title, not the LLM one (D-11/AC-11)', async () => {
      await createService({ llm: true });
      const longContent = 'L'.repeat(4001);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate({ content: longContent })]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow(longContent));
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      const payload = memoriesRepo.updateAggregated.mock.calls[0][2];
      expect(payload.content).toMatch(datedAppendRe(longContent, dto.content));
      expect(payload).not.toHaveProperty('title');
      expect(result.title).toBe('Existing title');
    });

    // ALY-36.7 (AC-11): still appends; truncation is now judged from content_length (the candidate
    // here has no content_length, so the held content length is the fallback).
    it('[pin:update-tail-candidate-truncation-at-500] a 4th+ candidate over 500 chars still appends a dated section to the full content, never the LLM merge (AC-11)', async () => {
      await createService({ llm: true });
      const tail = 'Z'.repeat(501);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        candidate({ id: 'mem-1', similarity: 0.9 }),
        candidate({ id: 'mem-2', similarity: 0.85 }),
        candidate({ id: 'mem-3', similarity: 0.8 }),
        { ...candidate({ id: 'mem-target', content: tail.slice(0, 500), similarity: 0.7 }), content_length: 501 },
      ]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow(tail));
      llmReturns(updateDecision());

      await service.save(ctx, dto as any);

      expect(memoriesRepo.updateAggregated.mock.calls[0][2].content).toMatch(datedAppendRe(tail, dto.content));
    });

    // ALY-36.7 (D-11): the deterministic merge is now the ONLY UPDATE path, with or without LLM merge fields.
    it('[pin:update-without-merged-content-appends] an UPDATE appends a dated section to the fresh full content and keeps the existing title (the only UPDATE path, D-11)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow('fresh full content'));
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      const payload = memoriesRepo.updateAggregated.mock.calls[0][2];
      expect(payload.content).toMatch(datedAppendRe('fresh full content', dto.content));
      expect(payload).not.toHaveProperty('title');
      expect(result.title).toBe('Existing title');
    });

    // ALY-36.7 (AC-12): the cap is counted in CODE POINTS over the whole result incl. the header.
    it('[pin:update-cap-utf16-length] a merged result of exactly 10000 code points (inclusive) updates', async () => {
      await createService({ llm: true });
      const existing = 'a'.repeat(10000 - HEADER_LEN - dto.content.length);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow(existing));
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('updated');
      expect(memoriesRepo.updateAggregated.mock.calls[0][2].content).toHaveLength(10000);
    });

    it('[pin:update-cap-utf16-length] 10001 code points degrades to ADD (merged_over_cap)', async () => {
      await createService({ llm: true });
      const existing = 'a'.repeat(10001 - HEADER_LEN - dto.content.length);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow(existing));
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    // FLIPPED by ALY-36.7 (AC-12): astral characters count as ONE code point, so this content
    // (well under 10000 code points, over 10000 UTF-16 units) is now UPDATED, not degraded to ADD.
    it('[pin:update-cap-utf16-length] astral characters count as one code point: under 10000 code points updates even above 10000 UTF-16 units (AC-12)', async () => {
      await createService({ llm: true });
      const existing = '\u{1F600}'.repeat(5000);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow(existing));
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      expect(Array.from(existing).length + HEADER_LEN + dto.content.length).toBeLessThan(10000);
      expect(existing.length + HEADER_LEN + dto.content.length).toBeGreaterThan(10000);
      expect(result.action).toBe('updated');
      expect(memoriesRepo.updateAggregated).toHaveBeenCalledTimes(1);
    });

    it('[pin:update-target-not-found-adds] a target the repository cannot return degrades to ADD', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(null);
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      expectCreatedWithoutMutatingTarget(result);
    });

    it('[pin:update-invalidated-target-adds] updateAggregated returning null (invalidated or gone) degrades to ADD', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.getOwned.mockResolvedValue(existingRow('existing content'));
      memoriesRepo.updateAggregated.mockResolvedValue(null);
      llmReturns(updateDecision());

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('created');
      expect(memoriesRepo.updateAggregated).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledTimes(1);
    });

    // FLIPPED by ALY-36.9 (AC-07): the invalidation is the actor-guarded write; a target the saver
    // does not own (rowCount 0) is left untouched and only an allowlisted `contradicts` is written.
    it('[pin:supersede-invalidates-candidate] SUPERSEDE of an OWNED target invalidates it through the actor-guarded write and writes the supersedes edge, in one transaction (AC-07)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      llmReturns({ action: 'SUPERSEDE', targetMemoryId: 'mem-target', confidence: 0.9 });

      const result = await service.save(ctx, dto as any);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, userId, 'tenant-1', 'mem-target', 'mem-new');
      expect(relationsRepo.createMany).toHaveBeenCalledWith(
        userId, 'tenant-1',
        [
          expect.objectContaining({
            source_id: 'mem-new',
            target_id: 'mem-target',
            relation_type: 'supersedes',
            created_by: 'system:conflict-resolver',
          }),
        ],
        { __tx: true },
      );
      expect(result).toEqual(
        expect.objectContaining({
          action: 'superseded',
          memoryId: 'mem-new',
          supersededMemoryId: 'mem-target',
        }),
      );
    });

    it('[pin:supersede-invalidates-candidate] SUPERSEDE of a teammate memory (rowCount 0) creates the new memory, leaves the target untouched and writes only contradicts (AC-07/D-13)', async () => {
      await createService({ llm: true });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([candidate()]);
      memoriesRepo.invalidate.mockResolvedValue(0);
      llmReturns({ action: 'SUPERSEDE', targetMemoryId: 'mem-target', confidence: 0.9 });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      const result = await service.save(ctx, dto as any);

      expect(result.action).toBe('created');
      expect(result.memoryId).toBe('mem-new');
      expect(result).not.toHaveProperty('supersededMemoryId');
      expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledTimes(1);
      expect(relationsRepo.createMany).toHaveBeenCalledTimes(1);
      expect(relationsRepo.createMany.mock.calls[0][2].map((e: any) => e.relation_type)).toEqual(['contradicts']);
      expect(result.links?.map((l) => l.relationType)).toEqual(['contradicts']);
      expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('"reason":"target_not_owned"');
      // The superseded target is not offered to the classifier a second time.
      expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------
  // Save: embedding and insert ordering
  // ---------------------------------------------------------------------
  describe('save(): embedding and insert', () => {
    // FLIPPED by ALY-36.11 (AC-15): same "nothing written" outcome, now the 503 contract.
    it('[pin:save-embedding-failure-rejects] an embedding failure before the candidate search is 503 EMBEDDING_UNAVAILABLE and writes nothing (AC-15)', async () => {
      await createService({ llm: false });
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('embedding down'));

      const err = await service.save(ctx, dto as any).catch((e) => e);

      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse()).toEqual({ code: 'EMBEDDING_UNAVAILABLE', message: 'memories.embedding_unavailable' });
      expect(JSON.stringify(err.getResponse())).not.toContain('embedding down');
      expect(embeddingsRepo.searchSimilarMemories).not.toHaveBeenCalled();
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
    });

    it('AC-15: a GeminiRateLimitError on the save embedding is the same 503, with no upstream text', async () => {
      await createService({ llm: false });
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new GeminiRateLimitError('embedding' as never, 1000));

      const err = await service.save(ctx, dto as any).catch((e) => e);

      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toEqual({ code: 'EMBEDDING_UNAVAILABLE', message: 'memories.embedding_unavailable' });
      expect(JSON.stringify(err.getResponse())).not.toMatch(/rate limit/i);
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    // FLIPPED by ALY-36.11 (AC-15): the vector travels IN the insert (same transaction); there is no
    // separate vector write after it any more.
    it('[pin:save-embedding-after-insert] the vector is written by the insert itself (same transaction), from title+content; no separate vector write', async () => {
      await createService({ llm: false });

      const result = await service.save(ctx, dto as any);

      expect(embeddingsService.generateDocumentEmbedding).toHaveBeenCalledWith(`${dto.title}\n\n${dto.content}`, expect.objectContaining({ timeoutMs: 8000 }));
      // Candidate query: top 8 (AC-23 caps candidates at 8; was 10, flipped by ALY-36.17) above the 0.60 linking threshold (other args may change with AC-34).
      const [, , , , candLimit, candThreshold] = embeddingsRepo.searchSimilarMemories.mock.calls[0];
      expect([candLimit, candThreshold]).toEqual([8, 0.6]);
      expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({ title: dto.title, content: dto.content }),
        { embedding: [0.1, 0.2], model: 'gemini-embedding-001' },
        ['team-1'], // ALY-36.12: the saver's teams, so the twin must be visible to them
        { lockWaitMs: expect.any(Number), assertRoom: expect.any(Function) }, // ALY-37.7 (AC-14): bounded advisory-lock wait; ALY-342: the plan check
      );
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(result.action).toBe('created');
    });

    // FLIPPED by ALY-36.11 (AC-15): there is no longer a window between the row and its vector, so a
    // failure of the insert (which carries the vector) leaves no row and no half-written state.
    it('[pin:save-vector-write-failure-leaves-row] a failing insert (it carries the vector) rejects the save; no separate vector write is attempted and no row is left half-written (AC-15)', async () => {
      await createService({ llm: false });
      memoriesRepo.createUnlessExactDuplicate.mockRejectedValue(new Error('insert failed'));

      await expect(service.save(ctx, dto as any)).rejects.toThrow('insert failed');

      expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledTimes(1);
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      expect(skillLinkService.autoLinkSkills).not.toHaveBeenCalled();
    });

    it('[pin:save-dedup-at-write-noop] a twin found at write time returns noop with similarity 1 and writes no vector', async () => {
      await createService({ llm: false });
      memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({
        memory: { ...createdRow, id: 'mem-twin' },
        deduplicated: true,
      });

      const result = await service.save(ctx, dto as any);

      expect(result).toEqual(
        expect.objectContaining({ action: 'noop', memoryId: 'mem-twin', similarity: 1 }),
      );
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      expect(skillLinkService.autoLinkSkills).not.toHaveBeenCalled();
    });

    describe('AC-16: an identical save by the author repairs the twin\'s missing vector', () => {
      const twinResult = (over: Record<string, unknown> = {}) => ({
        memory: { ...createdRow, id: 'mem-twin' },
        deduplicated: true,
        ...over,
      });

      it('embeds BEFORE the insert/lock call, then repairs with the actor, the content hash and embedding IS NULL; the answer stays noop', async () => {
        await createService({ llm: false });
        memoriesRepo.createUnlessExactDuplicate.mockResolvedValue(twinResult({ twinEmbeddingMissing: true }));

        const result = await service.save(ctx, dto as any);

        expect(result).toEqual(expect.objectContaining({ action: 'noop', memoryId: 'mem-twin', similarity: 1 }));
        expect(embeddingsService.generateDocumentEmbedding.mock.invocationCallOrder[0]).toBeLessThan(
          memoriesRepo.createUnlessExactDuplicate.mock.invocationCallOrder[0],
        );
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-twin', {
          embedding: [0.1, 0.2],
          model: 'gemini-embedding-001',
          expectedContentHash: embeddedTextHash(dto.title, dto.content),
          onlyIfMissing: true,
        });
      });

      it('a twin that already has its vector is not touched', async () => {
        await createService({ llm: false });
        memoriesRepo.createUnlessExactDuplicate.mockResolvedValue(twinResult({ twinEmbeddingMissing: false }));
        await service.save(ctx, dto as any);
        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      });

      it('a repair that touches 0 rows (already repaired / text changed meanwhile) is still a noop', async () => {
        await createService({ llm: false });
        memoriesRepo.createUnlessExactDuplicate.mockResolvedValue(twinResult({ twinEmbeddingMissing: true }));
        embeddingsRepo.updateMemoryEmbedding.mockResolvedValue(0);
        const result = await service.save(ctx, dto as any);
        expect(result.action).toBe('noop');
      });

      it('a failing repair is 503 EMBEDDING_UNAVAILABLE', async () => {
        await createService({ llm: false });
        memoriesRepo.createUnlessExactDuplicate.mockResolvedValue(twinResult({ twinEmbeddingMissing: true }));
        embeddingsRepo.updateMemoryEmbedding.mockRejectedValue(new Error('db down'));

        const err = await service.save(ctx, dto as any).catch((e) => e);

        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect(err.getResponse()).toEqual({ code: 'EMBEDDING_UNAVAILABLE', message: 'memories.embedding_unavailable' });
      });
    });

    it('[pin:save-autolinks-skills] a created memory is auto-linked to skills by tags; a failure does not break the save', async () => {
      await createService({ llm: false });
      skillLinkService.autoLinkSkills.mockRejectedValue(new Error('skills down'));

      const result = await service.save(ctx, dto as any);

      expect(skillLinkService.autoLinkSkills).toHaveBeenCalledWith(
        { userId, tenantId: 'tenant-1', teamIds: ['team-1'] },
        'mem-new',
        dto.tags,
      );
      expect(result.action).toBe('created');
    });
  });

  // ---------------------------------------------------------------------
  // Search degrade paths
  // ---------------------------------------------------------------------
  describe('search()', () => {
    const lightHit = (id: string, tags: string[]) => ({
      id,
      title: `T-${id}`,
      tags,
      priority_score: 0.5,
      similarity: 0.8,
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
    });

    it('[pin:search-embeds-query-as-document] the query is embedded with the document task type (AC-24 may change this)', async () => {
      await createService({ llm: false });

      await service.search(ctx, { query: 'find me' } as any);

      expect(embeddingsService.generateDocumentEmbedding).toHaveBeenCalledWith('find me');
    });

    it('[pin:search-threshold-retry] an empty result at 0.75 retries once at 0.55', async () => {
      await createService({ llm: false });

      await service.search(ctx, { query: 'q', limit: 3 } as any);

      expect(embeddingsRepo.searchMemoriesLight).toHaveBeenCalledTimes(2);
      // Only limit and threshold are pinned; the rest of the signature may change (AC-25/AC-34).
      const limitAndThreshold = embeddingsRepo.searchMemoriesLight.mock.calls.map((c) => [c[2], c[3]]);
      expect(limitAndThreshold).toEqual([[3, 0.75], [3, 0.55]]);
    });

    it('[pin:search-tags-filtered-after-limit] tags travel into the candidate SQL and are applied BEFORE the LIMIT, so matching rows past the limit are no longer lost (flipped by ALY-36.17, AC-25)', async () => {
      await createService({ llm: false });
      // The SQL already filtered: it returns only matching rows, at the client limit.
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('m2', ['wanted']),
        lightHit('m3', ['Wanted']),
      ]);

      const result = await service.search(ctx, { query: 'q', limit: 2, tags: ['wanted'] } as any);

      const call = embeddingsRepo.searchMemoriesLight.mock.calls[0];
      expect(call[2]).toBe(2);
      expect(call[8]).toEqual(['wanted']);
      // Two hits come back although the limit applies to the filtered set.
      expect(result.map((r) => r.id)).toEqual(['m2', 'm3']);
    });

    it('[pin:search-reinforce-awaited] returned hits are recorded in the access queue without awaiting the database, and a queue failure does not break the search (flipped by ALY-36.20, AC-27)', async () => {
      await createService({ llm: false });
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('m1', [])]);
      // A flush that would never finish must not matter: record() is synchronous and never awaits.
      accessQueue.record.mockImplementation(() => undefined);

      const result = await service.search(ctx, { query: 'q' } as any);

      expect(accessQueue.record).toHaveBeenCalledWith(
        { userId, tenantId: 'tenant-1', teamIds: ['team-1'] },
        ['m1'],
      );
      expect(result.map((r) => r.id)).toEqual(['m1']);

      accessQueue.record.mockImplementation(() => {
        throw new Error('queue broke');
      });
      await expect(service.search(ctx, { query: 'q' } as any)).resolves.toHaveLength(1);
    });

    it('[pin:search-embedding-failure-text-fallback] an embedding failure falls back to memoriesRepo.list over the visible union with sector and tenant, similarity 0 (flipped by ALY-36.17, AC-28)', async () => {
      await createService({ llm: false });
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('embedding down'));
      memoriesRepo.list.mockResolvedValue([
        {
          id: 'txt-1',
          title: 'Text hit',
          tags: ['wanted'],
          content: 'body',
          priority_score: 0.6,
          sector: 'knowledge',
          scope: 'personal',
          created_at: new Date('2026-01-01T00:00:00Z'),
          updated_at: new Date('2026-01-01T00:00:00Z'),
        },
      ]);

      const result = await service.search(ctx, {
        query: 'q',
        limit: 4,
        tags: ['wanted'],
        return_content: true,
        sector: 'knowledge',
      } as any);

      expect(embeddingsRepo.searchMemoriesLight).not.toHaveBeenCalled();
      // The visible union (tenant + teams), the sector and a case-insensitive tag filter are passed;
      // the repository list excludes invalidated rows for every path (AC-28).
      expect(memoriesRepo.list).toHaveBeenCalledWith(userId, {
        query: 'q',
        limit: 4,
        offset: 0,
        tags: ['wanted'],
        tagsIgnoreCase: true,
        includeContent: true,
        includeTeam: true,
        tenantId: 'tenant-1',
        teamIds: ['team-1'],
        sector: 'knowledge',
        scope: undefined,
        // ALY-126: the text fallback keeps priority order now that the route default is newest-first.
        sort: 'priority',
      });
      expect(result).toEqual([
        expect.objectContaining({ id: 'txt-1', similarity: 0, priorityScore: 0.6, content: 'body' }),
      ]);
      expect(accessQueue.record).toHaveBeenCalledWith(
        { userId, tenantId: 'tenant-1', teamIds: ['team-1'] },
        ['txt-1'],
      );
    });

    it('[pin:search-text-fallback-scope-team-filters-rows] with scope=team the text fallback keeps only rows whose scope is team', async () => {
      await createService({ llm: false });
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('embedding down'));
      memoriesRepo.list.mockResolvedValue([
        { id: 'p1', title: 'P', tags: [], scope: 'personal', sector: 'knowledge' },
        { id: 't1', title: 'T', tags: [], scope: 'team', sector: 'knowledge' },
      ]);

      const result = await service.search(ctx, { query: 'q', scope: 'team' } as any);

      expect(result.map((r) => r.id)).toEqual(['t1']);
    });

    it('[pin:search-vector-error-text-fallback] a vector search error (not only embedding) also falls back to text', async () => {
      await createService({ llm: false });
      embeddingsRepo.searchMemoriesLight.mockRejectedValue(new Error('pgvector down'));

      const result = await service.search(ctx, { query: 'q' } as any);

      expect(memoriesRepo.list).toHaveBeenCalledTimes(1);
      expect(result).toEqual([]);
    });
  });
});
