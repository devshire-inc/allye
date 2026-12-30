import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { TenantEmbeddingCapHttpException } from '../../../../modules/llm/infrastructure/retrying-embedding.port.js';
import { MemoriesService, embedDocumentWithModelOrUnavailable, embedDocumentDualOrUnavailable } from '../../../../modules/memories/memories.service.js';
import { RateLimitedHttpException } from '../../../../modules/llm/infrastructure/rate-limiter.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { GeminiRateLimitError } from '../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service.js';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { SafeUpstreamError } from '../../../../modules/memories/domain/safe-error.js';
import { createMockI18nService } from '../../../mocks.js';
import { TEST_USER_ID } from '../../../factories.js';

const createMockRepository = () => ({
  list: jest.fn(),
  getOwned: jest.fn(),
  getVisible: jest.fn(),
  countList: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  updateWithEmbedding: jest.fn(),
  delete: jest.fn(),
  updateAccessCount: jest.fn(),
  getStats: jest.fn(),
  listTagNames: jest.fn(),
  findPinnedPreferences: jest.fn(),
});

const createMockRelationsRepository = () => ({
  findNeighborsForMemories: jest.fn().mockResolvedValue([]),
});

const SCOPE = { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] };

describe('MemoriesService', () => {
  let service: MemoriesService;
  let repository: ReturnType<typeof createMockRepository>;
  let relationsRepository: ReturnType<typeof createMockRelationsRepository>;
  let embeddings: { generateDocumentEmbedding: jest.Mock };
  let accessQueue: { record: jest.Mock };

  beforeEach(async () => {
    repository = createMockRepository();
    relationsRepository = createMockRelationsRepository();
    accessQueue = { record: jest.fn() };
    embeddings = { generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1, 0.2]) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemoriesService,
        { provide: MemoriesRepository, useValue: repository },
        { provide: MemoryRelationsRepository, useValue: relationsRepository },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: EmbeddingsService, useValue: embeddings },
        { provide: MemoryAccessQueueService, useValue: accessQueue },
      ],
    }).compile();

    service = module.get<MemoriesService>(MemoriesService);
  });

  // ==================== list() ====================
  describe('list()', () => {
    it('should delegate to repository', async () => {
      const memories = [{ id: 'mem-1', title: 'Test', user_id: TEST_USER_ID }];
      repository.list.mockResolvedValue(memories);

      const options = { includeContent: true, includeMetadata: false, limit: 10, offset: 0, tenantId: 'ten-1' };
      const result = await service.list(TEST_USER_ID, options);

      expect(result).toEqual([{ ...memories[0], owned: true }]);
      expect(repository.list).toHaveBeenCalledWith(TEST_USER_ID, options);
    });

    it('should pass query and tags filters', async () => {
      repository.list.mockResolvedValue([]);

      const options = {
        includeContent: false,
        includeMetadata: false,
        limit: 20,
        offset: 0,
        query: 'search term',
        tags: ['tag1', 'tag2'],
        tenantId: 'ten-1',
      };
      await service.list(TEST_USER_ID, options);

      expect(repository.list).toHaveBeenCalledWith(TEST_USER_ID, options);
    });

    it('should enrich memories with relations when includeRelations is true', async () => {
      const memories = [
        { id: 'mem-1', title: 'A', user_id: TEST_USER_ID },
        { id: 'mem-2', title: 'B', user_id: 'someone-else' },
      ];
      repository.list.mockResolvedValue(memories);
      relationsRepository.findNeighborsForMemories.mockResolvedValue([
        {
          hit_id: 'mem-1',
          relation_type: 'extends',
          strength: 0.8,
          direction: 'outgoing',
          peer_id: 'mem-2',
          peer_title: 'B',
        },
      ]);

      const result = await service.list(TEST_USER_ID, {
        includeContent: false,
        limit: 10,
        offset: 0,
        includeRelations: true,
        tenantId: 'ten-1',
        teamIds: ['team-1', 'team-2'],
      } as any);

      expect(relationsRepository.findNeighborsForMemories).toHaveBeenCalledWith(
        ['mem-1', 'mem-2'],
        { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1', 'team-2'] },
      );
      expect(result).toHaveLength(2);
      expect((result[0] as any).relations).toEqual([
        {
          relationType: 'extends',
          direction: 'outgoing',
          peerId: 'mem-2',
          peerTitle: 'B',
          strength: 0.8,
        },
      ]);
      expect((result[1] as any).relations).toEqual([]);
    });

    it('adds an additive owned flag per row: user_id equals the caller (AC-37)', async () => {
      repository.list.mockResolvedValue([
        { id: 'mine', user_id: TEST_USER_ID, scope: 'team' },
        { id: 'theirs', user_id: 'teammate', scope: 'team' },
      ]);

      const result = await service.list(TEST_USER_ID, {
        includeContent: false,
        limit: 10,
        offset: 0,
        includeTeam: true,
        tenantId: 'ten-1',
      });

      expect(result.map((r) => [r.id, r.owned])).toEqual([
        ['mine', true],
        ['theirs', false],
      ]);
      // a teammate's identity is never revealed; the caller's own rows keep user_id
      expect(result[0]).toHaveProperty('user_id', TEST_USER_ID);
      expect(result[1]).not.toHaveProperty('user_id');
    });

    it('count() delegates to the repository with the same options', async () => {
      repository.countList.mockResolvedValue(7);
      const options = { includeContent: false, limit: 10, offset: 0, includeTeam: true, tenantId: 'ten-1' };

      await expect(service.count(TEST_USER_ID, options)).resolves.toBe(7);
      expect(repository.countList).toHaveBeenCalledWith(TEST_USER_ID, options);
    });

    it('should not call relations repository when includeRelations is false', async () => {
      repository.list.mockResolvedValue([{ id: 'mem-1' }]);
      await service.list(TEST_USER_ID, { includeContent: false, limit: 10, offset: 0, tenantId: 'ten-1' } as any);
      expect(relationsRepository.findNeighborsForMemories).not.toHaveBeenCalled();
    });
  });

  // ==================== requireOwned() (ALY-36 AC-02/AC-03) ====================
  describe('requireOwned()', () => {
    const visibleRow = { id: 'mem-1', user_id: 'teammate-secret-id', team_id: 'team-1' };

    it('returns the row for the author, never consulting getVisible', async () => {
      const memory = { id: 'mem-1', user_id: TEST_USER_ID };
      repository.getOwned.mockResolvedValue(memory);

      await expect(service.requireOwned(SCOPE, 'mem-1')).resolves.toBe(memory);
      expect(repository.getOwned).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1');
      expect(repository.getVisible).not.toHaveBeenCalled();
    });

    it('throws 403 memories.forbidden for a visible memory the caller did not author', async () => {
      repository.getOwned.mockResolvedValue(null);
      repository.getVisible.mockResolvedValue(visibleRow);

      await expect(service.requireOwned(SCOPE, 'mem-1')).rejects.toThrow(ForbiddenException);
      expect(repository.getVisible).toHaveBeenCalledWith(SCOPE, 'mem-1', {
        includeInvalidated: true,
      });
    });

    it('does not reveal the author anywhere in the 403 body', async () => {
      repository.getOwned.mockResolvedValue(null);
      repository.getVisible.mockResolvedValue({
        ...visibleRow,
        author_name: 'Teammate Name',
        author_email: 'teammate@example.com',
      });

      const err: ForbiddenException = await service
        .requireOwned(SCOPE, 'mem-1')
        .catch((e) => e);
      const body = JSON.stringify(err.getResponse());
      expect(body).toBe(JSON.stringify(new ForbiddenException('memories.forbidden').getResponse()));
      expect(body).not.toContain('teammate');
      expect(body).not.toContain('Teammate');
    });

    it('answers nonexistent and invisible ids with the identical 404 response', async () => {
      repository.getOwned.mockResolvedValue(null);
      // Nonexistent: getVisible finds nothing. Invisible (outsider, other
      // tenant, another user's personal) is indistinguishable: also nothing.
      repository.getVisible.mockResolvedValue(null);
      const nonexistent: NotFoundException = await service
        .requireOwned(SCOPE, '00000000-0000-4000-8000-000000000001')
        .catch((e) => e);
      const invisible: NotFoundException = await service
        .requireOwned(SCOPE, '00000000-0000-4000-8000-000000000002')
        .catch((e) => e);

      expect(nonexistent).toBeInstanceOf(NotFoundException);
      expect(invisible).toBeInstanceOf(NotFoundException);
      expect(nonexistent.getStatus()).toBe(invisible.getStatus());
      expect(nonexistent.getResponse()).toEqual(invisible.getResponse());
      expect(nonexistent.getResponse()).toEqual(
        new NotFoundException('memories.not_found').getResponse(),
      );
    });
  });

  // ==================== authorization precedes the write ====================
  describe('requireOwned runs before the repository write', () => {
    const order = (a: jest.Mock, b: jest.Mock) => [
      a.mock.invocationCallOrder[0],
      b.mock.invocationCallOrder[0],
    ];

    beforeEach(() => {
      repository.getOwned.mockResolvedValue({ id: 'mem-1', title: 'Old', content: 'c', updated_at: new Date() });
      repository.update.mockResolvedValue({});
      repository.updateWithEmbedding.mockResolvedValue({});
      repository.delete.mockResolvedValue({});
      repository.updateAccessCount.mockResolvedValue({});
    });

    it.each([
      ['update', () => service.update(SCOPE, 'mem-1', { title: 'X' } as any), () => repository.updateWithEmbedding],
      ['delete', () => service.delete(SCOPE, 'mem-1'), () => repository.delete],
      ['updateAccessCount', () => service.updateAccessCount(SCOPE, 'mem-1'), () => repository.updateAccessCount],
    ])('%s: the ownership check (getOwned) is invoked before the write', async (_n, run, write) => {
      await run();
      const [check, written] = order(repository.getOwned, write());
      expect(check).toBeDefined();
      expect(written).toBeDefined();
      expect(check).toBeLessThan(written);
    });
  });

  // ==================== getReadable() ====================
  describe('getReadable()', () => {
    const scope = { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] };
    const row = {
      id: 'mem-1',
      user_id: 'teammate',
      title: 'T',
      tags: [],
      scope: 'team',
      team_id: 'team-1',
      tenant_id: 'ten-1',
      invalidated_at: null as Date | null,
      updated_at: new Date('2026-01-01T00:00:00Z'),
    };

    it('reads through getVisible (never getOwned) and passes content/invalidated flags (D-15)', async () => {
      repository.getVisible.mockResolvedValue(row);

      await service.getReadable(scope, 'mem-1', true);

      expect(repository.getVisible).toHaveBeenCalledWith(scope, 'mem-1', {
        withContent: true,
        includeInvalidated: true,
      });
      expect(repository.getOwned).not.toHaveBeenCalled();
    });

    it('does not expose tenant_id, adds owned and the invalidatedAt contract', async () => {
      const when = new Date('2026-02-02T00:00:00Z');
      repository.getVisible.mockResolvedValue({ ...row, invalidated_at: when });

      const result = await service.getReadable(scope, 'mem-1');

      expect(result).not.toHaveProperty('tenant_id');
      expect(result).not.toHaveProperty('invalidated_at');
      expect(result).toEqual(
        expect.objectContaining({ id: 'mem-1', owned: false, invalidatedAt: when }),
      );
    });

    it('omits user_id for a non-owned row and keeps it for the caller\'s own', async () => {
      repository.getVisible.mockResolvedValue(row);
      expect(await service.getReadable(scope, 'mem-1')).not.toHaveProperty('user_id');

      repository.getVisible.mockResolvedValue({ ...row, user_id: TEST_USER_ID });
      expect(await service.getReadable(scope, 'mem-1')).toHaveProperty('user_id', TEST_USER_ID);
    });

    it('owned is true for the author and invalidatedAt is null for a live row', async () => {
      repository.getVisible.mockResolvedValue({ ...row, user_id: TEST_USER_ID });

      const result = await service.getReadable(scope, 'mem-1');

      expect(result).toEqual(expect.objectContaining({ owned: true, invalidatedAt: null }));
    });

    it('throws the existing not-found for an invisible or missing row', async () => {
      repository.getVisible.mockResolvedValue(null);

      await expect(service.getReadable(scope, 'nope')).rejects.toThrow(NotFoundException);
    });

    // AC-27 / AC-21: any visible reader's get is recorded (after the visibility check).
    it('records the read in the access queue with the reader snapshot, for a teammate too', async () => {
      repository.getVisible.mockResolvedValue(row);

      await service.getReadable(scope, 'mem-1');

      expect(accessQueue.record).toHaveBeenCalledTimes(1);
      expect(accessQueue.record).toHaveBeenCalledWith(
        { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] },
        ['mem-1'],
      );
    });

    it('never records an invisible or missing row (no record before the visibility check)', async () => {
      repository.getVisible.mockResolvedValue(null);

      await expect(service.getReadable(scope, 'nope')).rejects.toThrow(NotFoundException);

      expect(accessQueue.record).not.toHaveBeenCalled();
    });

    it('a queue failure never fails the read', async () => {
      repository.getVisible.mockResolvedValue(row);
      accessQueue.record.mockImplementation(() => {
        throw new Error('queue broke');
      });

      await expect(service.getReadable(scope, 'mem-1')).resolves.toEqual(
        expect.objectContaining({ id: 'mem-1' }),
      );
    });
  });

  // ==================== update() ====================
  describe('update()', () => {
    it('should update memory when it exists (no title/content change: the plain write, no embedding)', async () => {
      const memory = { id: 'mem-1', title: 'Old', updated_at: new Date('2026-05-10T10:00:00Z') };
      const updated = { id: 'mem-1', priority_score: 0.9 };
      repository.getOwned.mockResolvedValue(memory);
      repository.update.mockResolvedValue(updated);

      const dto = { priority_score: 0.9 };
      const result = await service.update(SCOPE, 'mem-1', dto as any);
      expect(result).toEqual(updated);
      expect(repository.update).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1', dto);
      expect(embeddings.generateDocumentEmbedding).not.toHaveBeenCalled();
      expect(repository.updateWithEmbedding).not.toHaveBeenCalled();
    });

    describe('AC-18: a title/content change regenerates the vector in the same statement', () => {
      const current = {
        id: 'mem-1',
        title: 'Old title',
        content: 'old content',
        updated_at: new Date('2026-05-10T10:00:00Z'),
      };

      beforeEach(() => {
        repository.getOwned.mockResolvedValue(current);
        repository.updateWithEmbedding.mockResolvedValue({ id: 'mem-1' });
      });

      it('reads the owned row WITH content, embeds title+content BEFORE the write, then one updateWithEmbedding', async () => {
        const result = await service.update(SCOPE, 'mem-1', { content: 'new content' } as any);

        expect(repository.getOwned).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1', { withContent: true });
        expect(embeddings.generateDocumentEmbedding).toHaveBeenCalledWith('Old title\n\nnew content', { context: { tenantId: 'ten-1', userId: TEST_USER_ID } });
        expect(repository.updateWithEmbedding).toHaveBeenCalledWith(
          TEST_USER_ID, 'ten-1',
          'mem-1',
          { content: 'new content' },
          { embedding: [0.1, 0.2], model: 'gemini-embedding-001' },
          { title: 'Old title', content: 'old content' },
        );
        expect(repository.update).not.toHaveBeenCalled();
        expect(result).toEqual({ id: 'mem-1' });
        expect(embeddings.generateDocumentEmbedding.mock.invocationCallOrder[0]).toBeLessThan(
          repository.updateWithEmbedding.mock.invocationCallOrder[0],
        );
      });

      it('D-04: stores the label the embedding port returned for the vector (generateEmbedding seam)', async () => {
        (embeddings as any).generateEmbedding = jest.fn().mockResolvedValue({
          embedding: [0.5, 0.6],
          model: 'or:google/gemini-embedding-001',
          dimensions: 2,
        });
        await service.update(SCOPE, 'mem-1', { content: 'new content' } as any);
        expect((embeddings as any).generateEmbedding).toHaveBeenCalledWith(
          'Old title\n\nnew content',
          expect.anything(),
          { context: { tenantId: 'ten-1', userId: TEST_USER_ID } },
        );
        expect(repository.updateWithEmbedding).toHaveBeenCalledWith(
          TEST_USER_ID, 'ten-1',
          'mem-1',
          { content: 'new content' },
          { embedding: [0.5, 0.6], model: 'or:google/gemini-embedding-001' },
          { title: 'Old title', content: 'old content' },
        );
      });

      it('D-04: an unusable label (> 50 chars) fails closed as the 503 and writes nothing', async () => {
        (embeddings as any).generateEmbedding = jest.fn().mockResolvedValue({
          embedding: [0.5],
          model: 'z'.repeat(51),
          dimensions: 1,
        });
        await expect(
          service.update(SCOPE, 'mem-1', { content: 'new content' } as any),
        ).rejects.toMatchObject({ response: expect.objectContaining({ code: 'EMBEDDING_UNAVAILABLE' }) });
        expect(repository.updateWithEmbedding).not.toHaveBeenCalled();
      });

      it('a title-only change embeds the NEW title with the existing content', async () => {
        await service.update(SCOPE, 'mem-1', { title: 'New title' } as any);
        expect(embeddings.generateDocumentEmbedding).toHaveBeenCalledWith('New title\n\nold content', { context: { tenantId: 'ten-1', userId: TEST_USER_ID } });
      });

      it('a patch that repeats the stored title/content is not a change: plain write, no provider call', async () => {
        repository.update.mockResolvedValue({ id: 'mem-1' });
        await service.update(SCOPE, 'mem-1', { title: 'Old title', content: 'old content', tags: ['x'] } as any);
        expect(embeddings.generateDocumentEmbedding).not.toHaveBeenCalled();
        expect(repository.update).toHaveBeenCalled();
      });

      it.each([
        ['a SafeUpstreamError', new SafeUpstreamError('Embedding generation', { status: 500 })],
        ['a GeminiRateLimitError', new GeminiRateLimitError('embedding' as never, 1000)],
        ['a plain provider error', new Error('boom')],
      ])('AC-15: %s => 503 EMBEDDING_UNAVAILABLE and NOTHING is written', async (_n, failure) => {
        embeddings.generateDocumentEmbedding.mockRejectedValue(failure);

        const err = await service.update(SCOPE, 'mem-1', { content: 'new' } as any).catch((e) => e);

        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect(err.getStatus()).toBe(503);
        expect(err.getResponse()).toEqual({
          code: 'EMBEDDING_UNAVAILABLE',
          message: 'memories.embedding_unavailable',
        });
        expect(JSON.stringify(err.getResponse())).not.toContain('boom');
        expect(repository.update).not.toHaveBeenCalled();
        expect(repository.updateWithEmbedding).not.toHaveBeenCalled();
      });

      it('If-Match mismatch is still a 409 before any provider call', async () => {
        await expect(
          service.update(SCOPE, 'mem-1', { content: 'new' } as any, '2026-05-09T00:00:00.000Z'),
        ).rejects.toThrow(ConflictException);
        expect(embeddings.generateDocumentEmbedding).not.toHaveBeenCalled();
      });

      it('authorization (403/404) precedes the provider call', async () => {
        repository.getOwned.mockResolvedValue(null);
        repository.getVisible.mockResolvedValue({ id: 'mem-1', user_id: 'teammate' });
        await expect(service.update(SCOPE, 'mem-1', { content: 'new' } as any)).rejects.toThrow(ForbiddenException);
        expect(embeddings.generateDocumentEmbedding).not.toHaveBeenCalled();
      });

      it('keeps the pinned re-derivation when sector changes together with the content', async () => {
        await service.update(SCOPE, 'mem-1', { content: 'new', sector: 'preferences' } as any);
        expect(repository.updateWithEmbedding.mock.calls[0][3]).toEqual({
          content: 'new',
          sector: 'preferences',
          pinned: true,
        });
      });
    });

    it('should throw NotFoundException when memory does not exist', async () => {
      repository.getOwned.mockResolvedValue(null);

      await expect(service.update(SCOPE, 'not-found', { title: 'X' } as any))
        .rejects.toThrow(NotFoundException);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('403 and no write when the memory is visible but authored by someone else', async () => {
      repository.getOwned.mockResolvedValue(null);
      repository.getVisible.mockResolvedValue({ id: 'mem-1', user_id: 'teammate' });

      await expect(service.update(SCOPE, 'mem-1', { title: 'X' } as any, '2026-05-09T00:00:00.000Z'))
        .rejects.toThrow(ForbiddenException);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('should accept matching If-Match and update', async () => {
      const updatedAt = new Date('2026-05-10T10:00:00.000Z');
      const memory = { id: 'mem-1', title: 'Old', updated_at: updatedAt };
      const updated = { id: 'mem-1', priority_score: 0.1 };
      repository.getOwned.mockResolvedValue(memory);
      repository.update.mockResolvedValue(updated);

      const result = await service.update(SCOPE,
        'mem-1',
        { priority_score: 0.1 } as any,
        updatedAt.toISOString(),
      );
      expect(result).toEqual(updated);
    });

    it('should throw ConflictException on If-Match mismatch', async () => {
      const memory = { id: 'mem-1', title: 'Old', updated_at: new Date('2026-05-10T10:00:00.000Z') };
      repository.getOwned.mockResolvedValue(memory);

      await expect(
        service.update(SCOPE, 'mem-1', { title: 'X' } as any, '2026-05-09T00:00:00.000Z'),
      ).rejects.toThrow(ConflictException);
      expect(repository.update).not.toHaveBeenCalled();
    });

    // TEMA-2112 — sector change re-derives ONLY pinned; scope/team_id are
    // untouched (scope promotion is governed — Phase 4).
    it('re-derives pinned=true when sector changes to preferences', async () => {
      repository.getOwned.mockResolvedValue({ id: 'mem-1', title: 'Old' });
      repository.update.mockResolvedValue({ id: 'mem-1' });

      await service.update(SCOPE, 'mem-1', { sector: 'preferences' } as any);

      expect(repository.update).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1', {
        sector: 'preferences',
        pinned: true,
      });
    });

    it('re-derives pinned=false when sector changes to a non-preferences sector', async () => {
      repository.getOwned.mockResolvedValue({ id: 'mem-1', title: 'Old' });
      repository.update.mockResolvedValue({ id: 'mem-1' });

      await service.update(SCOPE, 'mem-1', { sector: 'decisions' } as any);

      expect(repository.update).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1', {
        sector: 'decisions',
        pinned: false,
      });
    });

    it('does not touch pinned when sector is not part of the update', async () => {
      repository.getOwned.mockResolvedValue({ id: 'mem-1', title: 'Old' });
      repository.update.mockResolvedValue({ id: 'mem-1' });

      await service.update(SCOPE, 'mem-1', { priority_score: 0.4 } as any);

      const data = repository.update.mock.calls[0][3];
      expect(data).not.toHaveProperty('pinned');
    });
  });

  // ==================== delete() ====================
  describe('delete()', () => {
    it('should delete memory when it exists', async () => {
      const memory = { id: 'mem-1', title: 'Test' };
      repository.getOwned.mockResolvedValue(memory);
      repository.delete.mockResolvedValue(undefined);

      await service.delete(SCOPE, 'mem-1');
      expect(repository.delete).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1');
    });

    it('403 and no write when the memory is visible but authored by someone else', async () => {
      repository.getOwned.mockResolvedValue(null);
      repository.getVisible.mockResolvedValue({ id: 'mem-1', user_id: 'teammate' });

      await expect(service.delete(SCOPE, 'mem-1')).rejects.toThrow(ForbiddenException);
      expect(repository.delete).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when memory does not exist', async () => {
      repository.getOwned.mockResolvedValue(null);

      await expect(service.delete(SCOPE, 'not-found'))
        .rejects.toThrow(NotFoundException);
      expect(repository.delete).not.toHaveBeenCalled();
    });
  });

  describe('listTagNames() (ALY-126 BR-06)', () => {
    it('delegates to the repository with the caller scope and returns the names', async () => {
      repository.listTagNames.mockResolvedValue(['b', 'a']);
      const result = await service.listTagNames(TEST_USER_ID, ['team-1'], 'ten-1');
      expect(repository.listTagNames).toHaveBeenCalledWith(TEST_USER_ID, ['team-1'], 'ten-1');
      expect(result).toEqual(['b', 'a']);
    });
  });

  // ==================== getStats() ====================
  describe('getStats()', () => {
    const ALL_SECTORS = [
      'decisions',
      'sessions',
      'patterns',
      'incidents',
      'plans',
      'knowledge',
      'preferences',
    ];

    const baseRawStats = {
      total: 0,
      active: 0,
      archived: 0,
      relationsTotal: 0,
      orphans: 0,
      topConnected: null,
      bySector: [],
      byScope: [],
    };

    it('computes avgRelationsPerMemory as (relationsTotal * 2 / active)', async () => {
      repository.getStats.mockResolvedValue({
        ...baseRawStats,
        total: 12,
        active: 10,
        archived: 2,
        relationsTotal: 25,
        orphans: 3,
        topConnected: { id: 'mem-top', title: 'Top', relationCount: 8 },
      });

      const result = await service.getStats(TEST_USER_ID, [], 'ten-1');

      expect(repository.getStats).toHaveBeenCalledWith(TEST_USER_ID, [], 'ten-1');
      expect(result.avgRelationsPerMemory).toBe(5);
      expect(result.orphans).toBe(3);
      expect(result.topConnected).toEqual({
        id: 'mem-top',
        title: 'Top',
        relationCount: 8,
      });
    });

    it('returns avgRelationsPerMemory=0 when active is zero', async () => {
      repository.getStats.mockResolvedValue(baseRawStats);

      const result = await service.getStats(TEST_USER_ID, [], 'ten-1');

      expect(result.avgRelationsPerMemory).toBe(0);
      expect(result.topConnected).toBeNull();
    });

    it('forwards the visible team set to the repository', async () => {
      repository.getStats.mockResolvedValue(baseRawStats);

      await service.getStats(TEST_USER_ID, ['team-1', 'team-2'], 'ten-1');

      expect(repository.getStats).toHaveBeenCalledWith(
        TEST_USER_ID,
        ['team-1', 'team-2'],
        'ten-1',
      );
    });

    it('zero-fills all 7 sectors in MEMORY_SECTORS order', async () => {
      repository.getStats.mockResolvedValue({
        ...baseRawStats,
        bySector: [{ sector: 'patterns', count: 2, recentCount: 1 }],
      });

      const result = await service.getStats(TEST_USER_ID, ['team-1'], 'ten-1');

      expect(result.bySector.map((s) => s.sector)).toEqual(ALL_SECTORS);
      expect(result.bySector).toContainEqual({
        sector: 'patterns',
        count: 2,
        recentCount: 1,
      });
      for (const entry of result.bySector) {
        if (entry.sector !== 'patterns') {
          expect(entry).toEqual({
            sector: entry.sector,
            count: 0,
            recentCount: 0,
          });
        }
      }
    });

    it('zero-fills byScope with personal and team entries', async () => {
      repository.getStats.mockResolvedValue({
        ...baseRawStats,
        byScope: [{ scope: 'team', count: 5 }],
      });

      const result = await service.getStats(TEST_USER_ID, ['team-1'], 'ten-1');

      expect(result.byScope).toEqual([
        { scope: 'personal', count: 0 },
        { scope: 'team', count: 5 },
      ]);
    });

    it('ignores unknown sectors not in the taxonomy', async () => {
      // The sector column is free text with a default; legacy values
      // outside the canonical taxonomy must not leak into the payload.
      repository.getStats.mockResolvedValue({
        ...baseRawStats,
        bySector: [{ sector: 'legacy-junk', count: 9, recentCount: 0 }],
      });

      const result = await service.getStats(TEST_USER_ID, ['team-1'], 'ten-1');

      expect(result.bySector).toHaveLength(7);
      expect(result.bySector.map((s) => s.sector)).toEqual(ALL_SECTORS);
      for (const entry of result.bySector) {
        expect(entry.count).toBe(0);
        expect(entry.recentCount).toBe(0);
      }
    });
  });

  // ==================== updateAccessCount() ====================
  describe('updateAccessCount()', () => {
    it('should delegate to repository with the actor first, after requireOwned', async () => {
      repository.getOwned.mockResolvedValue({ id: 'mem-1' });
      repository.updateAccessCount.mockResolvedValue({ count: 1 });

      const result = await service.updateAccessCount(SCOPE, 'mem-1');
      expect(result).toEqual({ count: 1 });
      expect(repository.updateAccessCount).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', 'mem-1');
    });

    it('is author-only: 403 for a visible teammate memory, no write', async () => {
      repository.getOwned.mockResolvedValue(null);
      repository.getVisible.mockResolvedValue({ id: 'mem-1', user_id: 'teammate' });

      await expect(service.updateAccessCount(SCOPE, 'mem-1')).rejects.toThrow(ForbiddenException);
      expect(repository.updateAccessCount).not.toHaveBeenCalled();
    });

    it('is 404 for an invisible or nonexistent id, no write', async () => {
      repository.getOwned.mockResolvedValue(null);
      repository.getVisible.mockResolvedValue(null);

      await expect(service.updateAccessCount(SCOPE, 'mem-1')).rejects.toThrow(NotFoundException);
      expect(repository.updateAccessCount).not.toHaveBeenCalled();
    });
  });

  // ==================== getPreferencesBriefing() ====================
  describe('getPreferencesBriefing()', () => {
    const TENANT = 'tenant-a';

    it('calls the repository with exactly the user and the tenant and maps rows to the DTO shape', async () => {
      const createdAt = new Date('2026-01-01');
      const updatedAt = new Date('2026-01-02');
      repository.findPinnedPreferences.mockResolvedValue([
        {
          id: 'pref-1',
          title: 'Coding style',
          content: 'Prefers tabs over spaces',
          tags: ['preference'],
          created_at: createdAt,
          updated_at: updatedAt,
        },
      ]);

      const result = await service.getPreferencesBriefing(TEST_USER_ID, TENANT);

      expect(repository.findPinnedPreferences).toHaveBeenCalledTimes(1);
      expect(repository.findPinnedPreferences.mock.calls[0]).toEqual([TEST_USER_ID, TENANT]);
      expect(result).toEqual({
        items: [
          {
            id: 'pref-1',
            title: 'Coding style',
            content: 'Prefers tabs over spaces',
            tags: ['preference'],
            createdAt,
            updatedAt,
          },
        ],
      });
    });

    it('returns an empty items list when the user has no pinned preferences', async () => {
      repository.findPinnedPreferences.mockResolvedValue([]);

      const result = await service.getPreferencesBriefing(TEST_USER_ID, TENANT);

      expect(result).toEqual({ items: [] });
    });

    // ALY-193 AC-14: no resolved tenant → empty list without a query.
    it.each([
      ['null', null],
      ['undefined', undefined],
      ['empty string', ''],
    ])('returns { items: [] } without calling the repository when the tenant is %s', async (_label, tenant) => {
      const result = await service.getPreferencesBriefing(TEST_USER_ID, tenant);

      expect(result).toEqual({ items: [] });
      expect(repository.findPinnedPreferences).not.toHaveBeenCalled();
    });
  });
});

describe('embedDocumentWithModelOrUnavailable (ALY-37.5: 429 overload vs 503 provider failure)', () => {
  const logger = { warn: jest.fn() } as any;
  const make = (impl: jest.Mock) => ({ generateDocumentEmbedding: impl });

  it('keeps the one-arg call when no options are given (s1 contract)', async () => {
    const fn = jest.fn().mockResolvedValue([1]);
    await embedDocumentWithModelOrUnavailable(make(fn) as any, 'text', logger);
    expect(fn).toHaveBeenCalledWith('text');
    expect(fn.mock.calls[0]).toHaveLength(1);
  });

  it('forwards signal, timeoutMs and context when given', async () => {
    const fn = jest.fn().mockResolvedValue([1]);
    const opts = { timeoutMs: 1000, context: { tenantId: 't', userId: 'u' } };
    await embedDocumentWithModelOrUnavailable(make(fn) as any, 'text', logger, opts);
    expect(fn).toHaveBeenCalledWith('text', opts);
  });

  it('rethrows a limiter-origin overload as the 429 with Retry-After', async () => {
    const overload = new RateLimitedHttpException(2000);
    const fn = jest.fn().mockRejectedValue(overload);
    await expect(embedDocumentWithModelOrUnavailable(make(fn) as any, 'x', logger)).rejects.toBe(overload);
  });

  it('rethrows the enforced tenant-cap 429 instead of the 503 (ALY-223.5)', async () => {
    const cap = new TenantEmbeddingCapHttpException('cap');
    const fn = jest.fn().mockRejectedValue(cap);
    await expect(embedDocumentWithModelOrUnavailable(make(fn) as any, 'x', logger)).rejects.toBe(cap);
    const dual = { generateDocumentEmbedding: jest.fn(), embedDocumentDual: jest.fn().mockRejectedValue(cap) };
    await expect(embedDocumentDualOrUnavailable(dual as any, 'x', logger)).rejects.toBe(cap);
  });

  it('maps every other failure to the s1 503 EMBEDDING_UNAVAILABLE', async () => {
    for (const err of [new Error('boom'), new GeminiRateLimitError('embedding', 5), new SafeUpstreamError('Embedding generation', 'x')]) {
      const fn = jest.fn().mockRejectedValue(err);
      const e = await embedDocumentWithModelOrUnavailable(make(fn) as any, 'x', logger).catch((x) => x);
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(e.getResponse()).toMatchObject({ code: 'EMBEDDING_UNAVAILABLE' });
    }
  });
});

