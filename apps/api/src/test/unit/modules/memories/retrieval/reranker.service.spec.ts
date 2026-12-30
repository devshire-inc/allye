import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { RerankerService } from '../../../../../modules/memories/retrieval/reranker.service';

const mockRerank = jest.fn();

jest.mock('cohere-ai', () => ({
  CohereClient: jest.fn().mockImplementation(() => ({
    rerank: mockRerank,
  })),
}));

describe('RerankerService', () => {
  let service: RerankerService;

  const candidates = [
    { id: 'a', text: 'Postgres GIN index trade-off' },
    { id: 'b', text: 'React hooks best practices' },
    { id: 'c', text: 'Deploying to Railway with Docker' },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.COHERE_API_KEY;
    delete process.env.COHERE_RERANK_MODEL;
    delete process.env.COHERE_RERANK_TIMEOUT_MS;
  });

  async function createService(apiKey: string | null = 'test-key') {
    if (apiKey) {
      process.env.COHERE_API_KEY = apiKey;
    } else {
      delete process.env.COHERE_API_KEY;
    }

    const module: TestingModule = await Test.createTestingModule({
      providers: [RerankerService],
    }).compile();

    service = module.get<RerankerService>(RerankerService);
  }

  describe('cohere path', () => {
    it('reorders candidates by the relevance score Cohere returns', async () => {
      await createService();
      mockRerank.mockResolvedValueOnce({
        results: [
          { index: 2, relevanceScore: 0.95 },
          { index: 0, relevanceScore: 0.4 },
        ],
      });

      const result = await service.rerank('deploy question', candidates, 2);

      expect(result).toEqual({
        items: [
          { id: 'c', score: 0.95 },
          { id: 'a', score: 0.4 },
        ],
        source: 'cohere',
      });
      expect(mockRerank).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'deploy question',
          documents: [
            { text: candidates[0].text },
            { text: candidates[1].text },
            { text: candidates[2].text },
          ],
          topN: 2,
          model: 'rerank-v3.5',
        }),
        expect.anything(),
      );
    });

    it('uses a custom model when COHERE_RERANK_MODEL is set', async () => {
      process.env.COHERE_RERANK_MODEL = 'rerank-v4.0-pro';
      await createService();
      mockRerank.mockResolvedValueOnce({ results: [{ index: 0, relevanceScore: 0.5 }] });

      await service.rerank('q', candidates, 1);

      expect(mockRerank).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'rerank-v4.0-pro' }),
        expect.anything(),
      );
    });
  });

  describe('skip path (cost optimization)', () => {
    it('skips the provider call when there are no candidates', async () => {
      await createService();

      const result = await service.rerank('q', [], 5);

      expect(result).toEqual({ items: [], source: 'skipped' });
      expect(mockRerank).not.toHaveBeenCalled();
    });

    it('skips the provider call when candidates already fit within topN', async () => {
      await createService();

      const result = await service.rerank('q', candidates, 5);

      expect(result).toEqual({
        items: [
          { id: 'a', score: 0 },
          { id: 'b', score: 0 },
          { id: 'c', score: 0 },
        ],
        source: 'skipped',
      });
      expect(mockRerank).not.toHaveBeenCalled();
    });
  });

  describe('fallback path (never throws)', () => {
    it('falls back to input order truncated to topN when the API key is missing', async () => {
      await createService(null);

      const result = await service.rerank('q', candidates, 2);

      expect(result).toEqual({
        items: [
          { id: 'a', score: 0 },
          { id: 'b', score: 0 },
        ],
        source: 'fallback',
      });
      expect(mockRerank).not.toHaveBeenCalled();
    });

    it('falls back to input order when Cohere rejects the request', async () => {
      await createService();
      mockRerank.mockRejectedValueOnce(new Error('cohere boom'));

      const result = await service.rerank('q', candidates, 2);

      expect(result).toEqual({
        items: [
          { id: 'a', score: 0 },
          { id: 'b', score: 0 },
        ],
        source: 'fallback',
      });
    });

    it('falls back to input order when the request times out', async () => {
      process.env.COHERE_RERANK_TIMEOUT_MS = '10';
      await createService();
      mockRerank.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ results: [] }), 1000)),
      );

      const result = await service.rerank('q', candidates, 2);

      expect(result).toEqual({
        items: [
          { id: 'a', score: 0 },
          { id: 'b', score: 0 },
        ],
        source: 'fallback',
      });
    });

    it('falls back to input order when Cohere returns a malformed response', async () => {
      await createService();
      mockRerank.mockResolvedValueOnce({ notResults: true });

      const result = await service.rerank('q', candidates, 2);

      expect(result).toEqual({
        items: [
          { id: 'a', score: 0 },
          { id: 'b', score: 0 },
        ],
        source: 'fallback',
      });
    });

    it('never throws when topN is 0 — degrades to an empty result, not an error', async () => {
      await createService(null);

      await expect(service.rerank('q', candidates, 0)).resolves.toEqual({
        items: [],
        source: 'fallback',
      });
    });
  });

  describe('getTelemetry() (TEMA-2102)', () => {
    it('starts at zero for every outcome', async () => {
      await createService();

      expect(service.getTelemetry()).toEqual({
        cohereCalls: 0,
        fallbackCalls: 0,
        skippedCalls: 0,
      });
    });

    it('counts a successful cohere call', async () => {
      await createService();
      mockRerank.mockResolvedValueOnce({ results: [{ index: 0, relevanceScore: 0.5 }] });

      await service.rerank('q', candidates, 1);

      expect(service.getTelemetry()).toEqual({
        cohereCalls: 1,
        fallbackCalls: 0,
        skippedCalls: 0,
      });
    });

    it('counts a missing-key degradation as fallback', async () => {
      await createService(null);

      await service.rerank('q', candidates, 2);

      expect(service.getTelemetry()).toEqual({
        cohereCalls: 0,
        fallbackCalls: 1,
        skippedCalls: 0,
      });
    });

    it('counts a Cohere error as fallback', async () => {
      await createService();
      mockRerank.mockRejectedValueOnce(new Error('boom'));

      await service.rerank('q', candidates, 2);

      expect(service.getTelemetry().fallbackCalls).toBe(1);
    });

    it('counts an empty-pool or already-small-enough pool as skipped', async () => {
      await createService();

      await service.rerank('q', [], 5);
      await service.rerank('q', candidates, 5);

      expect(service.getTelemetry()).toEqual({
        cohereCalls: 0,
        fallbackCalls: 0,
        skippedCalls: 2,
      });
    });
  });

  describe('log redaction (AC-32)', () => {
    it('logs only the error class/status when Cohere fails, never its message or body', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      await createService();
      mockRerank.mockRejectedValue(
        Object.assign(new Error('bad request: query=SECRET-QUERY text=SECRET-MEMORY token=sk-FAKE'), { status: 502, body: 'SECRET-MEMORY' }),
      );

      const result = await service.rerank('SECRET-QUERY', candidates, 2);

      expect(result.source).toBe('fallback');
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('Cohere rerank failed, degrading to RRF order: Error status=502');
      for (const f of ['SECRET-QUERY', 'SECRET-MEMORY', 'sk-FAKE']) expect(logged).not.toContain(f);
      warn.mockRestore();
    });
  });
});
