import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import {
  EmbeddingsRepository,
  INDEX_MEMORIES_LIMIT,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { TenantEmbeddingCapHttpException } from '../../../../modules/llm/infrastructure/ai-budget.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';

describe('EmbeddingsController', () => {
  let controller: EmbeddingsController;
  let embeddingsService: Record<string, jest.Mock>;
  let embeddingsRepository: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] },
  };

  // ALY-37: ids-only actor context every provider call must carry.
  const actor = { context: { tenantId: 'tenant-1', userId: 'user-1' } };

  beforeEach(async () => {
    embeddingsService = {
      generateEmbedding: jest.fn(),
      batchGenerateEmbeddings: jest.fn(),
      generateQueryEmbedding: jest.fn(),
      formatEmbeddingForPg: jest.fn(),
      generateDocumentEmbedding: jest.fn(),
      embedDocumentDual: jest.fn(),
      recordV2WriteFailure: jest.fn(),
    };

    embeddingsRepository = {
      searchSimilar: jest.fn(),
      searchSimilarByText: jest.fn(),
      getMemoriesWithoutEmbedding: jest.fn(),
      updateMemoryEmbedding: jest.fn(),
      updateMemoryEmbeddingV2: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [EmbeddingsController],
      providers: [
        { provide: EmbeddingsService, useValue: embeddingsService },
        { provide: EmbeddingsRepository, useValue: embeddingsRepository },
      ],
    })
      .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<EmbeddingsController>(EmbeddingsController);
  });

  describe('generateEmbedding', () => {
    it('should generate embedding with default task type', async () => {
      const dto = { text: 'Hello world' };
      const expected = { embedding: [0.1, 0.2], model: 'gemini' };
      embeddingsService.generateEmbedding.mockResolvedValue(expected);

      const result = await controller.generateEmbedding(dto as any);

      expect(embeddingsService.generateEmbedding).toHaveBeenCalledWith('Hello world', 'RETRIEVAL_DOCUMENT', undefined);
      expect(result).toEqual(expected);
    });

    it('should use provided task type', async () => {
      const dto = { text: 'Query text', taskType: 'RETRIEVAL_QUERY' };
      embeddingsService.generateEmbedding.mockResolvedValue({});

      await controller.generateEmbedding(dto as any);

      expect(embeddingsService.generateEmbedding).toHaveBeenCalledWith('Query text', 'RETRIEVAL_QUERY', undefined);
    });
  });

  describe('ALY-37: tenant-attributed provider calls', () => {
    it('generate passes the authenticated actor context', async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({});
      await controller.generateEmbedding({ text: 'x' } as any, mockReq);
      expect(embeddingsService.generateEmbedding).toHaveBeenCalledWith('x', 'RETRIEVAL_DOCUMENT', actor);
    });

    it('generate/batch passes the authenticated actor context', async () => {
      embeddingsService.batchGenerateEmbeddings.mockResolvedValue([]);
      await controller.batchGenerateEmbeddings({ texts: ['a'] } as any, mockReq);
      expect(embeddingsService.batchGenerateEmbeddings).toHaveBeenCalledWith(['a'], 'RETRIEVAL_DOCUMENT', actor);
    });

    it('a request without an actor still works, untenanted (no context)', async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [1] });
      await expect(controller.generateEmbedding({ text: 'x' } as any, {} as any)).resolves.toEqual({ embedding: [1] });
      expect(embeddingsService.generateEmbedding).toHaveBeenCalledWith('x', 'RETRIEVAL_DOCUMENT', undefined);
    });

    it('index/memories attributes every embedding to the caller', async () => {
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue([{ id: 'm1', title: 't', content: 'c' }]);
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [0.1], model: 'gemini-embedding-001', dimensions: 1 });
      embeddingsService.embedDocumentDual.mockResolvedValue({
        v1: { embedding: [0.1], model: 'gemini-embedding-001', dimensions: 1 },
        v2: null,
      });
      embeddingsRepository.updateMemoryEmbedding.mockResolvedValue(1);

      await controller.indexMemories(mockReq);

      // ALY-38.5: index/memories dual-embeds (v1 + guarded v2), so it
      // attributes through embedDocumentDual and never through generateEmbedding.
      expect(embeddingsService.generateEmbedding).not.toHaveBeenCalled();
      expect(embeddingsService.embedDocumentDual).toHaveBeenCalledTimes(1);
      expect(embeddingsService.embedDocumentDual.mock.calls[0][1]).toEqual(actor);
    });
  });

  describe('batchGenerateEmbeddings', () => {
    it('should generate batch embeddings with default task type', async () => {
      const dto = { texts: ['text1', 'text2'] };
      const expected = [{ embedding: [0.1] }, { embedding: [0.2] }];
      embeddingsService.batchGenerateEmbeddings.mockResolvedValue(expected);

      const result = await controller.batchGenerateEmbeddings(dto as any);

      expect(embeddingsService.batchGenerateEmbeddings).toHaveBeenCalledWith(['text1', 'text2'], 'RETRIEVAL_DOCUMENT', undefined);
      expect(result).toEqual(expected);
    });
  });

  describe('searchSimilar', () => {
    it('should search similar content with defaults', async () => {
      const dto = { query: 'search query' };
      const queryEmbedding = [0.1, 0.2, 0.3];
      const formattedVector = '[0.1,0.2,0.3]';
      const expected = [{ id: 'mem-1', similarity: 0.95 }];

      embeddingsService.generateQueryEmbedding.mockResolvedValue(queryEmbedding);
      embeddingsService.formatEmbeddingForPg.mockReturnValue(formattedVector);
      embeddingsRepository.searchSimilar.mockResolvedValue(expected);

      const result = await controller.searchSimilar(mockReq, dto as any);

      expect(embeddingsService.generateQueryEmbedding).toHaveBeenCalledWith('search query', actor);
      expect(embeddingsService.formatEmbeddingForPg).toHaveBeenCalledWith(queryEmbedding);
      expect(embeddingsRepository.searchSimilar).toHaveBeenCalledWith(
        'user-1', 'tenant-1', formattedVector, ['memories'], 10, 0.7, 'v1', ['team-1', 'team-2'],
      );
      expect(result).toEqual(expected);
    });

    it('should use provided tables, limit, and threshold', async () => {
      const dto = { query: 'test', tables: ['memories'], limit: 5, threshold: 0.8 };
      embeddingsService.generateQueryEmbedding.mockResolvedValue([]);
      embeddingsService.formatEmbeddingForPg.mockReturnValue('[]');
      embeddingsRepository.searchSimilar.mockResolvedValue([]);

      await controller.searchSimilar(mockReq, dto as any);

      expect(embeddingsRepository.searchSimilar).toHaveBeenCalledWith(
        'user-1', 'tenant-1', '[]', ['memories'], 5, 0.8, 'v1', ['team-1', 'team-2'],
      );
    });
  });

  describe('searchSimilar without a query embedding (ALY-377 AC-10)', () => {
    it.each([
      ['the daily AI budget is used up', new TenantEmbeddingCapHttpException(new Date())],
      ['the provider fails', new Error('provider down')],
    ])('answers by text when %s', async (_name, error) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const rows = [{ id: 'mem-1', similarity: 0 }];
      embeddingsService.generateQueryEmbedding.mockRejectedValue(error);
      embeddingsRepository.searchSimilarByText.mockResolvedValue(rows);

      await expect(controller.searchSimilar(mockReq, { query: 'my words' } as never)).resolves.toEqual(rows);

      expect(embeddingsRepository.searchSimilarByText).toHaveBeenCalledWith('user-1', 'tenant-1', 'my words', ['memories'], 10);
      expect(embeddingsRepository.searchSimilar).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('my words');
      warn.mockRestore();
    });
  });

  describe('indexMemories', () => {
    it('should index memories without embeddings', async () => {
      const memories = [
        { id: 'mem-1', title: 'Memory 1', content: 'Content 1' },
        { id: 'mem-2', title: null, content: 'Content 2' },
      ];
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue(memories);
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: { embedding: [0.1, 0.2], model: 'gemini-embedding-001', dimensions: 2 }, v2: null });
      embeddingsRepository.updateMemoryEmbedding.mockResolvedValue(1);

      const result = await controller.indexMemories(mockReq);

      // ALY-36.11 (AC-34): a stated limit, and the authenticated user is the actor.
      expect(INDEX_MEMORIES_LIMIT).toBe(100);
      expect(embeddingsRepository.getMemoriesWithoutEmbedding).toHaveBeenCalledWith('user-1', 'tenant-1', INDEX_MEMORIES_LIMIT);
      expect(embeddingsRepository.updateMemoryEmbedding).toHaveBeenCalledWith(
        'user-1', 'tenant-1',
        'mem-1',
        {
          embedding: [0.1, 0.2],
          model: 'gemini-embedding-001',
          expectedContentHash: embeddedTextHash('Memory 1', 'Content 1'),
          onlyIfMissing: true,
        },
      );
      expect(embeddingsRepository.updateMemoryEmbedding).toHaveBeenCalledWith(
        'user-1', 'tenant-1',
        'mem-2',
        expect.objectContaining({ expectedContentHash: embeddedTextHash(null, 'Content 2') }),
      );
      expect(embeddingsService.embedDocumentDual).toHaveBeenCalledTimes(2);
      expect(embeddingsService.embedDocumentDual).toHaveBeenCalledWith('Memory 1\n\nContent 1', actor);
      expect(embeddingsService.embedDocumentDual).toHaveBeenCalledWith('\n\nContent 2', actor);
      expect(embeddingsRepository.updateMemoryEmbedding).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ indexed: 2 });
    });

    it('should continue indexing when one memory fails', async () => {
      const memories = [
        { id: 'mem-1', title: 'OK', content: 'ok' },
        { id: 'mem-2', title: 'Fail', content: 'fail' },
        { id: 'mem-3', title: 'OK2', content: 'ok2' },
      ];
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue(memories);
      embeddingsService.embedDocumentDual
        .mockResolvedValueOnce({ v1: { embedding: [0.1], model: 'gemini-embedding-001', dimensions: 1 }, v2: null })
        .mockRejectedValueOnce(new Error('API error'))
        .mockResolvedValueOnce({ v1: { embedding: [0.3], model: 'gemini-embedding-001', dimensions: 1 }, v2: null });
      embeddingsRepository.updateMemoryEmbedding.mockResolvedValue(1);

      const result = await controller.indexMemories(mockReq);

      expect(result).toEqual({ indexed: 2 });
      expect(embeddingsRepository.updateMemoryEmbedding).toHaveBeenCalledTimes(2);
    });

    it('logs a failed index with the error class only, never the raw error text', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue([{ id: 'mem-1', title: 'T', content: 'c' }]);
      embeddingsService.embedDocumentDual.mockRejectedValue(new Error('upstream quoted: my secret memory text'));

      await controller.indexMemories(mockReq);

      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('mem-1');
      expect(logged).toContain('Error');
      expect(logged).not.toContain('secret memory text');
      errorSpy.mockRestore();
    });

    it('does not count a row whose guarded write touched nothing (changed or not the caller\'s)', async () => {
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue([
        { id: 'mem-1', title: 'A', content: 'a' },
        { id: 'mem-2', title: 'B', content: 'b' },
      ]);
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: { embedding: [0.1], model: 'gemini-embedding-001', dimensions: 1 }, v2: null });
      embeddingsRepository.updateMemoryEmbedding.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

      const result = await controller.indexMemories(mockReq);

      expect(result).toEqual({ indexed: 1 });
    });
  
    it('D-04: stores the label the port returned for the vector, never the constant', async () => {
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue([{ id: 'mem-1', title: 'T', content: 'c' }]);
      embeddingsService.embedDocumentDual.mockResolvedValue({
        v1: { embedding: [0.4], model: 'or:google/gemini-embedding-001', dimensions: 1 },
        v2: null,
      });
      embeddingsRepository.updateMemoryEmbedding.mockResolvedValue(1);
      await controller.indexMemories(mockReq);
      expect(embeddingsRepository.updateMemoryEmbedding).toHaveBeenCalledWith(
        'user-1', 'tenant-1',
        'mem-1',
        expect.objectContaining({ model: 'or:google/gemini-embedding-001' }),
      );
    });

    describe('ALY-38.5 dual write of the index route', () => {
      const mem = [{ id: 'mem-1', title: 'T', content: 'c' }];
      const V2 = { embedding: new Array(768).fill(0.2), model: 'or:qwen/qwen3-embedding-8b@768', dimensions: 768 };
      const dual = (v2: unknown) =>
        embeddingsService.embedDocumentDual.mockResolvedValue({
          v1: { embedding: [0.1], model: 'gemini-embedding-001', dimensions: 1 },
          v2,
        });
      beforeEach(() => {
        embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue(mem);
        embeddingsRepository.updateMemoryEmbedding.mockResolvedValue(1);
        embeddingsRepository.updateMemoryEmbeddingV2.mockResolvedValue(1);
      });

      it('active v1: no v2Required; a usable v2 is written with the guarded v2 writer', async () => {
        dual(V2);
        await expect(controller.indexMemories(mockReq)).resolves.toEqual({ indexed: 1 });
        expect(embeddingsService.embedDocumentDual.mock.calls[0][1]).toEqual(actor);
        expect(embeddingsRepository.updateMemoryEmbeddingV2).toHaveBeenCalledWith('user-1', 'tenant-1', 'mem-1', {
          embedding: V2.embedding,
          model: V2.model,
          expectedContentHash: embeddedTextHash('T', 'c'),
          onlyIfMissing: true,
        });
      });

      it('active v1: a missing v2 only skips the v2 write', async () => {
        dual(null);
        await expect(controller.indexMemories(mockReq)).resolves.toEqual({ indexed: 1 });
        expect(embeddingsRepository.updateMemoryEmbeddingV2).not.toHaveBeenCalled();
      });

      it('active v1: a failing v2 write counts and never fails the row', async () => {
        dual(V2);
        embeddingsRepository.updateMemoryEmbeddingV2.mockRejectedValue(new Error('db'));
        await expect(controller.indexMemories(mockReq)).resolves.toEqual({ indexed: 1 });
        expect(embeddingsService.recordV2WriteFailure).toHaveBeenCalledWith('WriteFailed');
      });

      it('active v2: v2Required is passed; a v2 failure indexes nothing and writes nothing', async () => {
        (embeddingsService as any).activeVersion = 'v2';
        embeddingsService.embedDocumentDual.mockRejectedValue(new Error('v2 down'));
        await expect(controller.indexMemories(mockReq)).resolves.toEqual({ indexed: 0 });
        expect(embeddingsService.embedDocumentDual.mock.calls[0][1]).toEqual({ ...actor, v2Required: true });
        expect(embeddingsRepository.updateMemoryEmbedding).not.toHaveBeenCalled();
      });

      it('active v2: an unusable v2 result writes neither vector', async () => {
        (embeddingsService as any).activeVersion = 'v2';
        dual({ ...V2, model: '  ' });
        await expect(controller.indexMemories(mockReq)).resolves.toEqual({ indexed: 0 });
        expect(embeddingsRepository.updateMemoryEmbedding).not.toHaveBeenCalled();
        expect(embeddingsService.recordV2WriteFailure).toHaveBeenCalledWith('UnusableResult');
      });
    });

    it.each(['', '   ', 'x'.repeat(51)])('D-04: an unusable label (%p chars) indexes nothing', async (bad) => {
      embeddingsRepository.getMemoriesWithoutEmbedding.mockResolvedValue([{ id: 'mem-1', title: 'T', content: 'c' }]);
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: { embedding: [0.4], model: bad, dimensions: 1 }, v2: null });
      const result = await controller.indexMemories(mockReq);
      expect(result).toEqual({ indexed: 0 });
      expect(embeddingsRepository.updateMemoryEmbedding).not.toHaveBeenCalled();
    });
  });
});
