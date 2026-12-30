import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { RelocationService } from '../../../../modules/memories/relocation.service';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository';
import {
  EmbeddingsRepository,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { MemoriesService } from '../../../../modules/memories/memories.service';
import { PrismaService } from '../../../../database/prisma.service';
import { LLM_PORT } from '../../../../modules/llm/ports/llm.port';
import { createFakeLlmPort } from '../../../mocks';
import { EMBEDDING_THRESHOLDS } from '../../../../modules/embeddings/embedding-thresholds';

// ALY-37.3 (AC-20): the real SectorClassifierService runs against a fake LlmPort.
const llmPort = createFakeLlmPort();

const createMockMemoriesRepository = () => ({
  listRelocationCandidates: jest.fn(),
  getOwned: jest.fn(),
  findManyByIdsScoped: jest.fn(),
  getOwnedEmbeddingState: jest.fn(),
  updateAggregatedLocked: jest.fn(),
  relocateToTeam: jest.fn(),
  invalidate: jest.fn(),
});

const createMockMemoryRelationsRepository = () => ({
  createMany: jest.fn(),
});

const createMockEmbeddingsRepository = () => ({
  searchSimilarInTeam: jest.fn(),
  updateMemoryEmbedding: jest.fn(),
});

const createMockEmbeddingsService = () => ({
  generateDocumentEmbedding: jest.fn(),
  formatEmbeddingForPg: jest.fn(),
});

const createMockSectorClassifier = () => ({
  classifySector: jest.fn(),
});

const createMockConflictResolver = () => ({
  resolve: jest.fn(),
});

const createMockPrismaService = () => ({
  $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
    cb({ __tx: true }),
  ),
  user: {
    update: jest.fn().mockResolvedValue({}),
    findUnique: jest.fn().mockResolvedValue({ memory_relocation_prompted_at: null }),
  },
});

describe('RelocationService', () => {
  let service: RelocationService;
  let memoriesRepo: ReturnType<typeof createMockMemoriesRepository>;
  let memoryRelationsRepo: ReturnType<typeof createMockMemoryRelationsRepository>;
  let embeddingsRepo: ReturnType<typeof createMockEmbeddingsRepository>;
  let embeddingsService: ReturnType<typeof createMockEmbeddingsService>;
  let sectorClassifier: ReturnType<typeof createMockSectorClassifier>;
  let conflictResolver: ReturnType<typeof createMockConflictResolver>;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let memoriesService: { requireOwned: jest.Mock };

  const ctx = {
    userId: 'user-1',
    activeTeamId: 'team-1',
    tenantId: 'tenant-1',
    teamIds: ['team-1'],
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    memoriesRepo = createMockMemoriesRepository();
    memoryRelationsRepo = createMockMemoryRelationsRepository();
    embeddingsRepo = createMockEmbeddingsRepository();
    embeddingsService = createMockEmbeddingsService();
    sectorClassifier = createMockSectorClassifier();
    conflictResolver = createMockConflictResolver();
    prisma = createMockPrismaService();
    memoriesService = { requireOwned: jest.fn().mockResolvedValue({ id: 'mem-1' }) };

    embeddingsService.generateDocumentEmbedding.mockResolvedValue([0.1, 0.2]);
    embeddingsService.formatEmbeddingForPg.mockReturnValue('[0.1,0.2]');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RelocationService,
        { provide: PrismaService, useValue: prisma },
        { provide: MemoriesRepository, useValue: memoriesRepo },
        { provide: MemoryRelationsRepository, useValue: memoryRelationsRepo },
        { provide: EmbeddingsRepository, useValue: embeddingsRepo },
        { provide: EmbeddingsService, useValue: embeddingsService },
        { provide: SectorClassifierService, useValue: sectorClassifier },
        { provide: ConflictResolverService, useValue: conflictResolver },
        { provide: MemoriesService, useValue: memoriesService },
      ],
    }).compile();

    service = module.get<RelocationService>(RelocationService);
  });

  describe('listCandidates', () => {
    it('attaches a sector/scope suggestion per candidate without persisting anything', async () => {
      memoriesRepo.listRelocationCandidates.mockResolvedValue({
        candidates: [
          {
            id: 'mem-1',
            title: 'Decided to use Postgres',
            content: 'We chose Postgres over Mongo for X reasons',
            tags: ['decision'],
            created_at: new Date('2026-01-01T00:00:00Z'),
            updated_at: new Date('2026-01-02T00:00:00Z'),
          },
        ],
        total: 1,
      });
      sectorClassifier.classifySector.mockResolvedValue({
        sector: 'decisions',
        confidence: 0.9,
        source: 'llm',
      });
      prisma.user.findUnique.mockResolvedValue({ memory_relocation_prompted_at: null });

      const result = await service.listCandidates(ctx, { limit: 20, offset: 0 });

      expect(result.total).toBe(1);
      expect(result.alreadyPrompted).toBe(false);
      expect(result.candidates[0]).toMatchObject({
        id: 'mem-1',
        suggestedSector: 'decisions',
        suggestedScope: 'team',
        confidence: 0.9,
        source: 'llm',
      });
      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('degrades team-sector suggestions to personal when the caller has no usable active team', async () => {
      memoriesRepo.listRelocationCandidates.mockResolvedValue({
        candidates: [
          {
            id: 'mem-1',
            title: 'T',
            content: 'C',
            tags: [],
            created_at: new Date(),
            updated_at: new Date(),
          },
        ],
        total: 1,
      });
      sectorClassifier.classifySector.mockResolvedValue({
        sector: 'decisions',
        confidence: 0.8,
        source: 'llm',
      });

      const noTeamCtx = { ...ctx, activeTeamId: null, teamIds: [] };
      const result = await service.listCandidates(noTeamCtx, { limit: 20, offset: 0 });

      expect(result.candidates[0].suggestedScope).toBe('personal');
    });

    it('ALY-37: classifies every candidate with the caller tenant/user context', async () => {
      memoriesRepo.listRelocationCandidates.mockResolvedValue({
        candidates: [
          { id: 'mem-1', title: 'T', content: 'C', tags: [], created_at: new Date(), updated_at: new Date() },
          { id: 'mem-2', title: 'T2', content: 'C2', tags: [], created_at: new Date(), updated_at: new Date() },
        ],
        total: 2,
      });
      sectorClassifier.classifySector.mockResolvedValue({ sector: 'decisions', confidence: 0.8, source: 'llm' });

      await service.listCandidates(ctx, { limit: 20, offset: 0 });

      expect(sectorClassifier.classifySector).toHaveBeenCalledTimes(2);
      for (const call of sectorClassifier.classifySector.mock.calls) {
        expect(call[1]).toEqual({ context: { tenantId: 'tenant-1', userId: 'user-1' } });
      }
    });

    it('reflects the one-time marker as alreadyPrompted', async () => {
      memoriesRepo.listRelocationCandidates.mockResolvedValue({ candidates: [], total: 0 });
      prisma.user.findUnique.mockResolvedValue({
        memory_relocation_prompted_at: new Date('2026-01-01T00:00:00Z'),
      });

      const result = await service.listCandidates(ctx, { limit: 20, offset: 0 });

      expect(result.alreadyPrompted).toBe(true);
    });
  });

  describe('applyRelocations', () => {
    const baseCandidate = {
      id: 'mem-1',
      title: 'Title',
      content: 'Content',
      tags: ['t'],
      scope: 'personal',
    };

    describe('author-only batch (ALY-36 AC-03)', () => {
      const scope = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] };

      it('authorizes every item through requireOwned with the caller scope before any work', async () => {
        // Preflight own-lookup (includeArchived, no content) misses; the apply lookup finds it.
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, _id: string, opts: any) =>
          opts?.withContent ? baseCandidate : null,
        );
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
        memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'x' });

        await service.applyRelocations(ctx, [
          { memoryId: 'mem-1', sector: 'decisions' },
          { memoryId: 'mem-2', sector: 'decisions' },
        ]);

        expect(memoriesService.requireOwned).toHaveBeenNthCalledWith(1, scope, 'mem-1');
        expect(memoriesService.requireOwned).toHaveBeenNthCalledWith(2, scope, 'mem-2');
      });

      it('403 for a visible memory the caller did not author: nothing relocated, marker untouched', async () => {
        memoriesService.requireOwned.mockRejectedValue(new ForbiddenException('memories.forbidden'));

        await expect(
          service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]),
        ).rejects.toThrow(ForbiddenException);
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
        expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      it('404 for an invisible memory', async () => {
        memoriesService.requireOwned.mockRejectedValue(new NotFoundException('memories.not_found'));

        await expect(
          service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]),
        ).rejects.toThrow(NotFoundException);
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
      });

      it('an own archived/stale item is skipped per item (200) and the other items are still processed', async () => {
        // mem-1: own but archived (getOwned with includeArchived finds it, scope no longer personal/visible).
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string, opts: any) => {
          if (id === 'mem-1') return opts?.includeArchived && !opts?.withContent ? { id } : null;
          return baseCandidate;
        });
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
        memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'mem-2' });
        memoriesService.requireOwned.mockRejectedValue(new NotFoundException('memories.not_found'));

        const results = await service.applyRelocations(ctx, [
          { memoryId: 'mem-1', sector: 'decisions' },
          { memoryId: 'mem-2', sector: 'decisions' },
        ]);

        expect(results).toEqual([
          { memoryId: 'mem-1', action: 'skipped', reason: 'candidate not found or already relocated' },
          expect.objectContaining({ memoryId: 'mem-2', action: 'relocated' }),
        ]);
        expect(memoriesService.requireOwned).not.toHaveBeenCalledWith(expect.anything(), 'mem-1');
      });

      it('an own archived item next to a visible non-owned item still fails the request with 403', async () => {
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string, opts: any) =>
          id === 'mem-1' && opts?.includeArchived && !opts?.withContent ? { id } : null,
        );
        memoriesService.requireOwned.mockRejectedValue(new ForbiddenException('memories.forbidden'));

        await expect(
          service.applyRelocations(ctx, [
            { memoryId: 'mem-1', sector: 'decisions' },
            { memoryId: 'mem-2', sector: 'decisions' },
          ]),
        ).rejects.toThrow(ForbiddenException);
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
      });

      it('the whole request fails when ANY item is not authorized: no earlier item is relocated', async () => {
        memoriesService.requireOwned
          .mockResolvedValueOnce({ id: 'mem-1' })
          .mockRejectedValueOnce(new ForbiddenException('memories.forbidden'));

        await expect(
          service.applyRelocations(ctx, [
            { memoryId: 'mem-1', sector: 'decisions' },
            { memoryId: 'mem-2', sector: 'decisions' },
          ]),
        ).rejects.toThrow(ForbiddenException);
        expect(embeddingsRepo.searchSimilarInTeam).not.toHaveBeenCalled();
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
      });
    });

    it('ADD: relocates the memory in place when no team conflicts exist', async () => {
      memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
      embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
      memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'mem-1' });

      const results = await service.applyRelocations(ctx, [
        { memoryId: 'mem-1', sector: 'decisions' },
      ]);

      expect(memoriesRepo.relocateToTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', {
        sector: 'decisions',
        teamId: 'team-1',
        pinned: false,
      });
      expect(results).toEqual([
        {
          memoryId: 'mem-1',
          action: 'relocated',
          reason: 'Moved to team scope under sector "decisions"',
        },
      ]);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { memory_relocation_prompted_at: expect.any(Date) },
      });
    });

    it('ALY-38.5: v1 keeps the legacy embed call and the 0.6 band; v2 embeds with version v2 and reads the v2 band', async () => {
      memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
      embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
      memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'mem-1' });

      await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);
      const v1Opts = embeddingsService.generateDocumentEmbedding.mock.calls[0][1];
      expect(v1Opts).not.toHaveProperty('version');
      expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][6]).toBe(0.6);
      expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][7]).toBe('v1');

      jest.clearAllMocks();
      memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
      embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
      memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'mem-1' });
      embeddingsService.generateDocumentEmbedding.mockResolvedValue([0.1, 0.2]);
      embeddingsService.formatEmbeddingForPg.mockReturnValue('[0.1,0.2]');
      (embeddingsService as any).activeVersion = 'v2';
      const original = EMBEDDING_THRESHOLDS.v2;
      jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', { ...original, 'smartMemory.link': 0.66 });
      try {
        await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);
      } finally {
        jest.restoreAllMocks();
      }
      expect(embeddingsService.generateDocumentEmbedding.mock.calls[0][1]).toEqual(
        expect.objectContaining({ version: 'v2' }),
      );
      expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][6]).toBe(0.66);
      expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][7]).toBe('v2');
    });

    describe('ALY-36.9: authorship of every mutation', () => {
      const teamHit = (similarity = 0.9, extra: Record<string, unknown> = {}) => ({
        id: 'team-mem-1',
        title: 'Existing',
        content: 'Existing content',
        similarity,
        ...extra,
      });
      const decide = (action: string, extra: Record<string, unknown> = {}) =>
        conflictResolver.resolve.mockResolvedValue({
          action,
          targetMemoryId: 'team-mem-1',
          confidence: 0.9,
          source: 'llm',
          ...extra,
        });
      /** getOwned: the personal source is the caller's; the team target is owned only when `ownsTarget`. */
      const owner = (ownsTarget: boolean) =>
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string) =>
          id === 'mem-1' ? baseCandidate : ownsTarget ? { id, tags: [] } : null,
        );
      const edge = () => memoryRelationsRepo.createMany.mock.calls.map((c: any[]) => c[2]).flat();

      beforeEach(() => {
        memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'mem-1' });
        memoriesRepo.invalidate.mockResolvedValue(1);
        memoryRelationsRepo.createMany.mockResolvedValue(1);
      });

      it('NOOP toward an OWNED target invalidates the source through the guarded write', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.97)]);
        decide('NOOP', { reason: 'already known' });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'mem-1', 'team-mem-1');
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
        expect(results).toEqual([
          // AC-32/D-03: a FIXED server string; the model reason ('already known') is not returned.
          { memoryId: 'mem-1', action: 'noop', reason: 'Already captured by an existing team memory', targetMemoryId: 'team-mem-1' },
        ]);
      });

      it('AC-07: NOOP toward a teammate memory becomes ADD with a similar edge; nothing is invalidated', async () => {
        owner(false);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.97)]);
        decide('NOOP');

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
        expect(memoriesRepo.relocateToTeam).toHaveBeenCalled();
        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'relocated' });
        expect(edge().map((e: any) => `${e.source_id}>${e.target_id}:${e.relation_type}`)).toEqual([
          'mem-1>team-mem-1:similar',
        ]);
        expect(memoryRelationsRepo.createMany.mock.calls[0][0]).toBe('user-1');
      });

      it('UPDATE: appends the saver text with the frozen merge, keeps the title, locks, and invalidates the source', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.8)]);
        // The model tries to author text: it is ignored entirely (D-11).
        decide('UPDATE', { mergedContent: 'MODEL TEXT', mergedTitle: 'MODEL TITLE' });
        memoriesRepo.updateAggregatedLocked.mockImplementation(async (_u: string, _t: string, _id: string, compute: any) => {
          const outcome = compute({ content: 'Existing content', tags: ['existing'], title: 'Existing' });
          return {
            kind: 'updated',
            row: {},
            updated: { title: 'Existing', content: outcome.content, tags: outcome.tags, updated_at: new Date(), vectorWritten: false },
          };
        });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.updateAggregatedLocked).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-mem-1', expect.any(Function), {
          vector: undefined,
        });
        const write = await memoriesRepo.updateAggregatedLocked.mock.results[0].value;
        expect(write.updated.content).toMatch(/^Existing content\n\n---\n\*\*Update \(\d{4}-\d{2}-\d{2}\)\*\*: Content$/);
        expect(write.updated.content).not.toContain('MODEL');
        expect(write.updated.tags).toEqual(expect.arrayContaining(['existing', 't']));
        // ALY-36.11 (AC-15/AC-16/AC-34): the locked UPDATE cleared the vector (no pre-lock vector
        // here), so the merged text is embedded after the commit and repaired with the ACTOR, the
        // content hash and `embedding IS NULL`.
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-mem-1', {
          embedding: [0.1, 0.2],
          model: 'gemini-embedding-001',
          expectedContentHash: embeddedTextHash('Existing', write.updated.content),
          onlyIfMissing: true,
        });
        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'mem-1', 'team-mem-1');
        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'merged', targetMemoryId: 'team-mem-1' });
      });

      it('UPDATE: a failing re-embed leaves the merged row with NULL (never stale), is logged by class only, and the item is still merged', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.8)]);
        decide('UPDATE');
        memoriesRepo.updateAggregatedLocked.mockResolvedValue({
          kind: 'updated',
          row: {},
          updated: { title: 'Existing', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: false },
        });
        embeddingsService.generateDocumentEmbedding
          .mockResolvedValueOnce([0.1, 0.2]) // similarity search embedding
          .mockRejectedValueOnce(new Error('secret upstream body'));

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(results[0]).toMatchObject({ action: 'merged' });
        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      });

      it('UPDATE: when the locked UPDATE already stored the vector there is no second write', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.8)]);
        decide('UPDATE');
        memoriesRepo.updateAggregatedLocked.mockResolvedValue({
          kind: 'updated',
          row: {},
          updated: { title: 'Existing', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: true },
        });

        await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      });

      it('UPDATE contained in the target -> noop, source invalidated', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.8)]);
        decide('UPDATE');
        memoriesRepo.updateAggregatedLocked.mockResolvedValue({ kind: 'skipped', reason: 'contained', row: {} });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(results[0]).toMatchObject({ action: 'noop', targetMemoryId: 'team-mem-1' });
        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'mem-1', 'team-mem-1');
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
      });

      it.each([
        ['over_cap', { kind: 'skipped', reason: 'over_cap', row: {} }],
        ['not_found (not the caller\'s target)', { kind: 'not_found' }],
        ['lock_timeout', { kind: 'lock_timeout' }],
      ])('UPDATE %s -> ADD with the item\'s own sector, similar edge, nothing invalidated', async (_n, outcome) => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.8)]);
        decide('UPDATE');
        memoriesRepo.updateAggregatedLocked.mockResolvedValue(outcome);

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.relocateToTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', {
          sector: 'decisions',
          teamId: 'team-1',
          pinned: false,
        });
        expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'relocated' });
        expect(edge().map((e: any) => e.relation_type)).toEqual(['similar']);
      });

      it('passes content_length through to the resolver candidates (AC-11)', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.8, { content_length: 6000 })]);
        decide('ADD');

        await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(conflictResolver.resolve.mock.calls[0][0].similar[0]).toMatchObject({
          id: 'team-mem-1',
          content_length: 6000,
        });
      });

      it('SUPERSEDE toward an OWNED target: guarded invalidation (rowCount 1) + supersedes edge in one transaction', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit()]);
        decide('SUPERSEDE');

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.relocateToTeam).toHaveBeenCalled();
        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'team-mem-1', 'mem-1');
        expect(memoryRelationsRepo.createMany).toHaveBeenCalledWith(
          'user-1', 'tenant-1',
          [expect.objectContaining({ source_id: 'mem-1', target_id: 'team-mem-1', relation_type: 'supersedes' })],
          { __tx: true },
        );
        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'superseded', targetMemoryId: 'team-mem-1' });
      });

      it('ALY-51: a SUPERSEDE guarded by the shrink guard (resolve gives ADD) relocates as ADD without persistSupersede', async () => {
        owner(true);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit(0.9, { content_length: 7914 })]);
        decide('ADD', { targetMemoryId: undefined, degradeReason: 'supersede_shrink_guard' });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.relocateToTeam).toHaveBeenCalled();
        expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
        expect(edge().map((e: any) => e.relation_type)).not.toContain('supersedes');
        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'relocated' });
      });

      it('AC-07/D-13: SUPERSEDE toward a teammate memory (rowCount 0) leaves it untouched and writes only contradicts', async () => {
        owner(false);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([teamHit()]);
        decide('SUPERSEDE');
        memoriesRepo.invalidate.mockResolvedValue(0);

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'team-mem-1', 'mem-1');
        expect(edge().map((e: any) => e.relation_type)).toEqual(['contradicts']);
        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'relocated', targetMemoryId: 'team-mem-1' });
      });
    });

    describe('ALY-36.21 (AC-29): the shared apply path', () => {
      const long = (seed: string, n: number) => seed.repeat(Math.ceil(n / seed.length)).slice(0, n);
      const SOURCE_FULL = `${long('alpha beta gamma ', 700)} SOURCE-TAIL`;
      const source = { ...baseCandidate, content: SOURCE_FULL };
      const snippet = (text: string) => text.slice(0, 500);
      const hit = (text: string, similarity: number, extra: Record<string, unknown> = {}) => ({
        id: 'team-mem-1',
        title: 'Existing',
        content: snippet(text),
        content_length: text.length,
        similarity,
        scope: 'team',
        ...extra,
      });
      /** The caller authored the team candidate `team-mem-1` (full content `targetFull`). */
      const ownTarget = (targetFull: string) => {
        memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'team-mem-1', user_id: 'user-1' }]);
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string, opts: any) => {
          if (id === 'mem-1') return source;
          return opts?.withContent
            ? { id, title: 'Existing', content: targetFull, tags: [], invalidated_at: null }
            : { id, title: 'Existing', tags: [], invalidated_at: null };
        });
      };

      beforeEach(() => {
        memoriesRepo.relocateToTeam.mockResolvedValue({ id: 'mem-1' });
        memoriesRepo.invalidate.mockResolvedValue(1);
        memoryRelationsRepo.createMany.mockResolvedValue(1);
        memoriesRepo.getOwnedEmbeddingState.mockResolvedValue(null);
      });

      it('AC-19: LLM down, top candidate 0.98 with DIFFERENT content -> relocated, never a NOOP on similarity alone', async () => {
        const target = `${long('different words entirely ', 800)} END`;
        ownTarget(target);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit(target, 0.98)]);
        conflictResolver.resolve.mockResolvedValue({
          action: 'NOOP',
          targetMemoryId: 'team-mem-1',
          confidence: 0.98,
          source: 'fallback',
          reason: 'near-certain duplicate by embedding similarity (deterministic)',
        });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(results[0]).toMatchObject({ memoryId: 'mem-1', action: 'relocated' });
        expect(memoriesRepo.relocateToTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', {
          sector: 'decisions',
          teamId: 'team-1',
          pinned: false,
        });
        expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
        // The identity check read the FULL content of the owned target, not the 500-char view.
        expect(memoriesRepo.getOwned).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-mem-1', { withContent: true });
      });

      it('AC-19: LLM down, 0.98 and IDENTICAL normalized content (compared on the full text) -> noop, source invalidated', async () => {
        // Same text with different whitespace: identical once normalized (AC-19, D-19).
        ownTarget(`  ${SOURCE_FULL}\n`.replace(/ /g, '  '));
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit(SOURCE_FULL, 0.98)]);
        conflictResolver.resolve.mockResolvedValue({
          action: 'NOOP',
          targetMemoryId: 'team-mem-1',
          confidence: 0.98,
          source: 'fallback',
          reason: 'near-certain duplicate by embedding similarity (deterministic)',
        });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(results[0]).toMatchObject({ action: 'noop', targetMemoryId: 'team-mem-1' });
        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'mem-1', 'team-mem-1');
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
      });

      it('AC-19: a fallback NOOP toward a teammate row stays an ADD with a similar edge', async () => {
        memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'team-mem-1', user_id: 'mate' }]);
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string) => (id === 'mem-1' ? source : null));
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit(SOURCE_FULL, 0.99)]);
        conflictResolver.resolve.mockResolvedValue({
          action: 'NOOP',
          targetMemoryId: 'team-mem-1',
          confidence: 0.99,
          source: 'fallback',
        });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(results[0]).toMatchObject({ action: 'relocated' });
        expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
        expect(memoryRelationsRepo.createMany.mock.calls[0][2][0]).toMatchObject({ relation_type: 'similar' });
      });

      it('AC-35: the source text already inside an OWN team candidate is a contained noop WITHOUT asking the resolver', async () => {
        const body = 'Rolled the release train to Thursday after the staging freeze was lifted';
        const dated = `Release notes\n\n---\n**Update (2026-01-02)**: ${body}`;
        ownTarget(dated);
        memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string, opts: any) =>
          id === 'mem-1'
            ? { ...baseCandidate, content: body }
            : opts?.withContent
              ? { id, title: 'Existing', content: dated, tags: ['t'], invalidated_at: null }
              : { id, title: 'Existing', tags: ['t'], invalidated_at: null },
        );
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit(dated, 0.8)]);

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(conflictResolver.resolve).not.toHaveBeenCalled();
        expect(results[0]).toMatchObject({ action: 'noop', targetMemoryId: 'team-mem-1' });
        expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, 'user-1', 'tenant-1', 'mem-1', 'team-mem-1');
        expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
      });

      it('FULL CONTENT: a >500-char source merges whole into a >500-char target; nothing truncated is written', async () => {
        const target = `${long('target body words ', 900)} TARGET-TAIL`;
        ownTarget(target);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit(target, 0.8)]);
        conflictResolver.resolve.mockResolvedValue({
          action: 'UPDATE',
          targetMemoryId: 'team-mem-1',
          confidence: 0.9,
          source: 'llm',
        });
        let written = '';
        memoriesRepo.updateAggregatedLocked.mockImplementation(async (_u: string, _t: string, _id: string, compute: any) => {
          const out = compute({ content: target, tags: [], title: 'Existing' });
          written = out.content;
          return { kind: 'updated', row: {}, updated: { title: 'Existing', content: out.content, tags: [], updated_at: new Date(), vectorWritten: true } };
        });

        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

        expect(results[0]).toMatchObject({ action: 'merged', targetMemoryId: 'team-mem-1' });
        expect(written.startsWith(target)).toBe(true);
        expect(written.endsWith(`: ${SOURCE_FULL}`)).toBe(true);
        expect(written).toContain('TARGET-TAIL');
        expect(written).toContain('SOURCE-TAIL');
        // The resolver was shown the REAL length of the candidate.
        expect(conflictResolver.resolve.mock.calls[0][0].similar[0]).toMatchObject({ content_length: target.length });
        expect(conflictResolver.resolve.mock.calls[0][0].newContent).toBe(SOURCE_FULL);
      });

      it('SECTOR/TEAM: the relocated row keeps the item sector and team (no classifier, no hardcoded knowledge)', async () => {
        memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
        const multi = { ...ctx, teamIds: ['team-1', 'team-2'] };

        await service.applyRelocations(multi, [{ memoryId: 'mem-1', sector: 'preferences', teamId: 'team-2' }]);

        expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][2]).toBe('team-2');        expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][0]).toBe(multi.tenantId);        expect(embeddingsRepo.searchSimilarInTeam.mock.calls[0][1]).toEqual(multi.teamIds);
        expect(memoriesRepo.relocateToTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', {
          sector: 'preferences',
          teamId: 'team-2',
          pinned: true,
        });
        expect(sectorClassifier.classifySector).not.toHaveBeenCalled();
      });

      it('SECTOR: an item without a sector takes the classifier result on the FULL content; the team still comes from the item', async () => {
        memoriesRepo.getOwned.mockResolvedValue(source);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
        sectorClassifier.classifySector.mockResolvedValue({ sector: 'incidents', confidence: 0.8, source: 'llm' });

        await service.applyRelocations(ctx, [{ memoryId: 'mem-1' } as any]);

        expect(sectorClassifier.classifySector).toHaveBeenCalledWith(
          { title: 'Title', content: SOURCE_FULL, tags: ['t'] },
          { context: { tenantId: 'tenant-1', userId: 'user-1' } },
        );
        expect(memoriesRepo.relocateToTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', {
          sector: 'incidents',
          teamId: 'team-1',
          pinned: false,
        });
      });

      it('EMBEDDING: one item whose embedding fails is skipped per item (no write); the others are still processed, no batch error', async () => {
        memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
        embeddingsService.generateDocumentEmbedding
          .mockRejectedValueOnce(new Error('secret upstream body'))
          .mockResolvedValue([0.1, 0.2]);

        const results = await service.applyRelocations(ctx, [
          { memoryId: 'mem-1', sector: 'decisions' },
          { memoryId: 'mem-2', sector: 'decisions' },
        ]);

        expect(results).toEqual([
          { memoryId: 'mem-1', action: 'skipped', reason: 'embedding unavailable, try again later' },
          expect.objectContaining({ memoryId: 'mem-2', action: 'relocated' }),
        ]);
        expect(memoriesRepo.relocateToTeam).toHaveBeenCalledTimes(1);
        expect(memoriesRepo.relocateToTeam.mock.calls[0][2]).toBe('mem-2');
        expect(prisma.user.update).toHaveBeenCalled();
      });

      it('HAND-OFF 36.9: a source invalidation that affects a count other than 1 is logged (ids and counts only)', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          ownTarget('Existing content');
          embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit('Existing content', 0.8)]);
          conflictResolver.resolve.mockResolvedValue({ action: 'NOOP', targetMemoryId: 'team-mem-1', confidence: 0.9, source: 'llm' });
          memoriesRepo.invalidate.mockResolvedValue(0);

          const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

          expect(results[0]).toMatchObject({ action: 'noop' });
          const lines = warn.mock.calls.map((c) => String(c[0]));
          expect(lines.some((l) => l.includes('mem-1') && l.includes('count=0'))).toBe(true);
        } finally {
          warn.mockRestore();
        }
      });

      it('MEDIC: an unexpected error on item 2 is reported as skipped (fixed reason); items 1 and 3 keep their results', async () => {
        memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
        embeddingsRepo.searchSimilarInTeam
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(new Error('secret db body'))
          .mockResolvedValueOnce([]);

        const results = await service.applyRelocations(ctx, [
          { memoryId: 'mem-1', sector: 'decisions' },
          { memoryId: 'mem-2', sector: 'decisions' },
          { memoryId: 'mem-3', sector: 'decisions' },
        ]);

        expect(results).toEqual([
          expect.objectContaining({ memoryId: 'mem-1', action: 'relocated' }),
          { memoryId: 'mem-2', action: 'skipped', reason: 'could not process this one, try again later' },
          expect.objectContaining({ memoryId: 'mem-3', action: 'relocated' }),
        ]);
        expect(JSON.stringify(results)).not.toContain('secret');
      });

      it('MEDIC: the authorization pre-check still fails the whole request (not swallowed per item)', async () => {
        memoriesRepo.getOwned.mockResolvedValue(null);
        memoriesService.requireOwned.mockRejectedValue(new ForbiddenException('memories.forbidden'));
        await expect(
          service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]),
        ).rejects.toThrow(ForbiddenException);
      });

      it('MEDIC: 51 items fail with the service-level BadRequest before any DB or provider call', async () => {
        const items = Array.from({ length: 51 }, (_, i) => ({ memoryId: `mem-${i}`, sector: 'decisions' as const }));
        await expect(service.applyRelocations(ctx, items)).rejects.toMatchObject({
          message: 'memories.relocation_too_many_items',
        });
        expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
        expect(embeddingsService.generateDocumentEmbedding).not.toHaveBeenCalled();
        expect(embeddingsRepo.searchSimilarInTeam).not.toHaveBeenCalled();
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      describe('D-21: a noop on the caller\'s own team row repairs a missing vector', () => {
        const noopSetup = () => {
          ownTarget('Existing content');
          embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit('Existing content', 0.9)]);
          conflictResolver.resolve.mockResolvedValue({ action: 'NOOP', targetMemoryId: 'team-mem-1', confidence: 0.9, source: 'llm' });
          memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({ embedding_missing: true, title: 'Existing', content: 'Existing content' });
        };

        it('NOOP: the own target with a NULL embedding is repaired (actor, hash, onlyIfMissing)', async () => {
          noopSetup();
          const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);
          expect(results[0]).toMatchObject({ action: 'noop' });
          expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-mem-1', {
            embedding: [0.1, 0.2],
            model: 'gemini-embedding-001',
            expectedContentHash: embeddedTextHash('Existing', 'Existing content'),
            onlyIfMissing: true,
          });
        });

        it('NOOP: a repair failure is logged by class and the item stays noop', async () => {
          noopSetup();
          embeddingsRepo.updateMemoryEmbedding.mockRejectedValue(new Error('secret upstream body'));
          const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);
          expect(results[0]).toMatchObject({ action: 'noop', targetMemoryId: 'team-mem-1' });
          expect(memoriesRepo.invalidate).toHaveBeenCalled();
        });

        it('NOOP: a failing state lookup does not fail the item either', async () => {
          noopSetup();
          memoriesRepo.getOwnedEmbeddingState.mockRejectedValue(new Error('db down'));
          const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);
          expect(results[0]).toMatchObject({ action: 'noop' });
        });

        it('contained noop: the own target with a NULL embedding is repaired', async () => {
          const body = 'Rolled the release train to Thursday after the staging freeze was lifted';
          const dated = `Release notes\n\n---\n**Update (2026-01-02)**: ${body}`;
          memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'team-mem-1', user_id: 'user-1' }]);
          memoriesRepo.getOwned.mockImplementation(async (_u: string, _t: string, id: string, opts: any) =>
            id === 'mem-1'
              ? { ...baseCandidate, content: body }
              : { id, title: 'Existing', tags: ['t'], invalidated_at: null, ...(opts?.withContent ? { content: dated } : {}) },
          );
          embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit(dated, 0.8)]);
          memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({ embedding_missing: true, title: 'Existing', content: dated });

          const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

          expect(results[0]).toMatchObject({ action: 'noop' });
          expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-mem-1', expect.objectContaining({ onlyIfMissing: true }));
        });
      });

      describe('ALY-37: every LLM and embedding call carries the caller tenant/user', () => {
        const actor = { context: { tenantId: 'tenant-1', userId: 'user-1' } };
        // ALY-223.5: embeddings of a relocation are background work (deferred, not 429, when the cap is enforced).
        const embedActor = {
          context: { tenantId: 'tenant-1', userId: 'user-1', background: true, caller: 'relocation' },
        };

        it('the item embedding, the sector classification and the conflict resolution are attributed', async () => {
          ownTarget('Existing content');
          embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit('Different words entirely', 0.8, { user_id: 'someone' })]);
          sectorClassifier.classifySector.mockResolvedValue({ sector: 'incidents', confidence: 0.8, source: 'llm' });
          conflictResolver.resolve.mockResolvedValue({ action: 'ADD', confidence: 0.9, source: 'llm' });

          await service.applyRelocations(ctx, [{ memoryId: 'mem-1' } as any]);

          expect(embeddingsService.generateDocumentEmbedding).toHaveBeenCalledWith(expect.any(String), embedActor);
          expect(sectorClassifier.classifySector).toHaveBeenCalledWith(expect.anything(), actor);
          expect(conflictResolver.resolve).toHaveBeenCalledWith(expect.anything(), actor);
        });

        it('the vector repair of a noop on an own team row is attributed', async () => {
          ownTarget('Existing content');
          embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit('Existing content', 0.9)]);
          conflictResolver.resolve.mockResolvedValue({ action: 'NOOP', targetMemoryId: 'team-mem-1', confidence: 0.9, source: 'llm' });
          memoriesRepo.getOwnedEmbeddingState.mockResolvedValue({ embedding_missing: true, title: 'Existing', content: 'Existing content' });

          await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

          expect(embeddingsService.generateDocumentEmbedding).toHaveBeenLastCalledWith('Existing\n\nExisting content', embedActor);
        });

        it('the post-commit re-embed of an UPDATE merge is attributed', async () => {
          ownTarget('Existing content');
          embeddingsRepo.searchSimilarInTeam.mockResolvedValue([hit('Existing content', 0.8)]);
          conflictResolver.resolve.mockResolvedValue({ action: 'UPDATE', targetMemoryId: 'team-mem-1', confidence: 0.9, source: 'llm' });
          memoriesRepo.updateAggregatedLocked.mockResolvedValue({
            kind: 'updated',
            row: {},
            updated: { title: 'Existing', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: false },
          });

          await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);

          expect(embeddingsService.generateDocumentEmbedding).toHaveBeenLastCalledWith('Existing\n\nmerged', embedActor);
        });
      });

      it('the result shape stays additive-only: only memoryId, action, reason and targetMemoryId appear', async () => {
        memoriesRepo.getOwned.mockResolvedValue(baseCandidate);
        embeddingsRepo.searchSimilarInTeam.mockResolvedValue([]);
        const results = await service.applyRelocations(ctx, [{ memoryId: 'mem-1', sector: 'decisions' }]);
        expect(Object.keys(results[0]).sort()).toEqual(['action', 'memoryId', 'reason']);
      });
    });

    it('skips a candidate when the caller has no usable destination team', async () => {
      const noTeamCtx = { ...ctx, activeTeamId: null, teamIds: [] };

      const results = await service.applyRelocations(noTeamCtx, [
        { memoryId: 'mem-1', sector: 'decisions' },
      ]);

      expect(results).toEqual([
        { memoryId: 'mem-1', action: 'skipped', reason: 'no usable destination team' },
      ]);
      expect(memoriesRepo.getOwned).not.toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', { withContent: true });
    });

    it('skips a candidate already relocated (not personal scope anymore)', async () => {
      memoriesRepo.getOwned.mockResolvedValue({ ...baseCandidate, scope: 'team' });

      const results = await service.applyRelocations(ctx, [
        { memoryId: 'mem-1', sector: 'decisions' },
      ]);

      expect(results).toEqual([
        {
          memoryId: 'mem-1',
          action: 'skipped',
          reason: 'candidate not found or already relocated',
        },
      ]);
    });
  });

  describe('ALY-36.21 (AC-29): sector classification concurrency across relocation calls', () => {
    it('two listCandidates calls of 10 candidates each (20 classifications) never exceed 3 in flight', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      llmPort.generateJson.mockReset();
      llmPort.generateJson.mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 3));
        inFlight -= 1;
        return {
          data: { sector: 'decisions', confidence: 0.9, reason: 'x' },
          usage: { inputTokens: null, outputTokens: null },
          costUsd: null,
          requestedModel: 'fake-model',
          servedModel: 'fake-model',
          servedProvider: 'fake',
          finishReason: 'stop',
          durationMs: 0,
        };
      });
      const rows = Array.from({ length: 10 }, (_, i) => ({
        id: `mem-${i}`,
        title: 'T',
        content: 'C',
        tags: [],
        created_at: new Date(),
        updated_at: new Date(),
      }));
      memoriesRepo.listRelocationCandidates.mockResolvedValue({ candidates: rows, total: 10 });
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          RelocationService,
          SectorClassifierService,
          { provide: LLM_PORT, useValue: llmPort },
          { provide: PrismaService, useValue: prisma },
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: memoryRelationsRepo },
          { provide: EmbeddingsRepository, useValue: embeddingsRepo },
          { provide: EmbeddingsService, useValue: embeddingsService },
          { provide: ConflictResolverService, useValue: conflictResolver },
          { provide: MemoriesService, useValue: memoriesService },
        ],
      }).compile();
      const real = module.get(RelocationService);

      const [a, b] = await Promise.all([
        real.listCandidates(ctx, { limit: 10, offset: 0 }),
        real.listCandidates(ctx, { limit: 10, offset: 0 }),
      ]);

      expect(a.candidates).toHaveLength(10);
      expect(b.candidates).toHaveLength(10);
      expect(llmPort.generateJson).toHaveBeenCalledTimes(20);
      expect(maxInFlight).toBeLessThanOrEqual(3);
      expect(maxInFlight).toBeGreaterThan(1);
    });
  });

  describe('dismiss', () => {
    it('sets the one-time marker without touching any memory', async () => {
      await service.dismiss(ctx);

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { memory_relocation_prompted_at: expect.any(Date) },
      });
      expect(memoriesRepo.relocateToTeam).not.toHaveBeenCalled();
    });
  });
});
