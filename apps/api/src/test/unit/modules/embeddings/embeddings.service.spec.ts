import { TenantEmbeddingCapHttpException } from '../../../../modules/llm/infrastructure/retrying-embedding.port.js';
import { RateLimitedHttpException } from '../../../../modules/llm/infrastructure/rate-limiter.js';
import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { EmbeddingsService, MEMORY_QUERY_TASK_TYPE, isAiBudgetRefusal } from '../../../../modules/embeddings/embeddings.service';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { GeminiRateLimitError } from '../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service';
import { EmbeddingTaskType } from '../../../../modules/embeddings/dto/generate-embedding.dto';
import { SearchableTable } from '../../../../modules/embeddings/dto/search-similar.dto';
import { EMBEDDING_PORT, EmbeddingError } from '../../../../modules/llm/ports/embedding.port';
import { createFakeEmbeddingPort } from '../../../mocks';

const createMockEmbeddingsRepository = () => ({
  searchSimilar: jest.fn(),
});

/** A 768-d vector whose first element is `first`, like the adapter returns. */
const vec = (first: number) => Array.from({ length: 768 }, (_, i) => (i === 0 ? first : 0.5));
const result = (first: number) => ({ vector: vec(first), model: 'gemini-embedding-001', dimensions: 768 });

describe('EmbeddingsService', () => {
  let service: EmbeddingsService;
  let repository: ReturnType<typeof createMockEmbeddingsRepository>;
  let port: ReturnType<typeof createFakeEmbeddingPort>;

  beforeEach(async () => {
    jest.clearAllMocks();
    repository = createMockEmbeddingsRepository();
    port = createFakeEmbeddingPort();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmbeddingsService,
        { provide: EmbeddingsRepository, useValue: repository },
        { provide: EMBEDDING_PORT, useValue: port },
      ],
    }).compile();

    service = module.get<EmbeddingsService>(EmbeddingsService);
  });

  it('generateEmbedding returns the port vector with model metadata through the document entry point', async () => {
    port.embedDocument.mockResolvedValue(result(7));

    const out = await service.generateEmbedding('hello world');

    expect(out.model).toBe('gemini-embedding-001');
    expect(out.dimensions).toBe(768);
    expect(out.embedding).toHaveLength(768);
    expect(out.embedding[0]).toBe(7);
    expect(port.embedDocument).toHaveBeenCalledWith('hello world', { intent: 'document' });
    expect(port.embedQuery).not.toHaveBeenCalled();
  });

  it('generateEmbedding maps every EmbeddingTaskType to a neutral intent', async () => {
    const expected: Record<EmbeddingTaskType, string> = {
      [EmbeddingTaskType.RETRIEVAL_QUERY]: 'search_query',
      [EmbeddingTaskType.RETRIEVAL_DOCUMENT]: 'document',
      [EmbeddingTaskType.SEMANTIC_SIMILARITY]: 'semantic_similarity',
      [EmbeddingTaskType.CLASSIFICATION]: 'classification',
      [EmbeddingTaskType.CLUSTERING]: 'clustering',
    };
    const types = Object.values(EmbeddingTaskType) as EmbeddingTaskType[];
    for (const taskType of types) {
      await service.generateEmbedding(`payload-${taskType}`, taskType);
    }

    expect(port.embedDocument).toHaveBeenCalledTimes(types.length);
    for (const taskType of types) {
      expect(port.embedDocument).toHaveBeenCalledWith(`payload-${taskType}`, {
        intent: expected[taskType],
      });
    }
  });

  it('passes signal, timeout and context through to the port', async () => {
    const signal = new AbortController().signal;
    const context = { tenantId: 't-1', userId: 'u-1' };

    await service.generateEmbedding('ctx', EmbeddingTaskType.RETRIEVAL_DOCUMENT, {
      signal,
      timeoutMs: 1234,
      context,
    });

    expect(port.embedDocument).toHaveBeenCalledWith('ctx', {
      signal,
      timeoutMs: 1234,
      context,
      intent: 'document',
    });
  });

  it('generateEmbedding surfaces a not configured port as a safe error', async () => {
    port.embedDocument.mockRejectedValue(new EmbeddingError('NotConfigured', { reason: 'missing_api_key' }));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    await expect(service.generateEmbedding('no init')).rejects.toThrow(
      'Embedding generation failed (EmbeddingError code=NotConfigured)',
    );
    errSpy.mockRestore();
  });

  it('batchGenerateEmbeddings batches texts of 50 and maps each vector', async () => {
    port.embedDocuments
      .mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => result(i + 1)))
      .mockResolvedValueOnce([result(51), result(52)]);
    jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

    const texts = Array.from({ length: 52 }, (_, i) => `text-${i}`);
    const results = await service.batchGenerateEmbeddings(texts, EmbeddingTaskType.RETRIEVAL_QUERY);

    expect(port.embedDocuments).toHaveBeenCalledTimes(2);
    expect(port.embedDocuments.mock.calls[0][0]).toHaveLength(50);
    expect(port.embedDocuments.mock.calls[1][0]).toHaveLength(2);
    expect(port.embedDocuments.mock.calls[0][1]).toEqual({ intent: 'search_query' });
    expect(results).toHaveLength(52);
    expect(results[0].embedding).toHaveLength(768);
    expect(results[0].embedding[0]).toBe(1);
    expect(results[51].embedding[0]).toBe(52);
  });

  it('formatEmbeddingForPg formats array as vector literal string', () => {
    const out = service.formatEmbeddingForPg([0.1, 0.2, 1]);
    expect(out).toBe('[0.1,0.2,1]');
  });

  it('batchGenerateEmbeddings returns empty array for empty input without a port call', async () => {
    const out = await service.batchGenerateEmbeddings([]);
    expect(out).toEqual([]);
    expect(port.embedDocuments).not.toHaveBeenCalled();
  });

  it('returns cached embedding on second generateEmbedding call', async () => {
    await service.generateEmbedding('same-text');
    await service.generateEmbedding('same-text');

    expect(port.embedDocument).toHaveBeenCalledTimes(1);
  });

  it('bypasses expired cache entries and regenerates embedding', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
    await service.generateEmbedding('ttl-text');
    expect(port.embedDocument).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(31 * 60 * 1000);
    await service.generateEmbedding('ttl-text');
    expect(port.embedDocument).toHaveBeenCalledTimes(2);

    jest.useRealTimers();
  });

  it('checkRateLimit throws after max requests in window', () => {
    const uid = 'rate-user';
    for (let i = 0; i < 60; i++) {
      service.checkRateLimit(uid);
    }
    expect(() => service.checkRateLimit(uid)).toThrow(/rate limit exceeded/i);
  });

  it('searchSimilar maps table names and forwards to repository', async () => {
    repository.searchSimilar.mockResolvedValue([
      { id: '2', table: 'memories', title: 'b', content: 'd', similarity: 0.95 },
    ]);

    const rows = await service.searchSimilar('user-1', 'tenant-1', {
      query: 'hello',
      limit: 1,
      threshold: 0.5,
      tables: ['memories'],
    }, ['team-1']);

    // AC-04: the user and the tenant are two different values, and the
    // caller's authorized teams travel with them.
    expect(repository.searchSimilar).toHaveBeenCalledWith(
      'user-1',
      'tenant-1',
      expect.any(String),
      [SearchableTable.MEMORIES],
      1,
      0.5,
      'v1',
      ['team-1'],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].similarity).toBe(0.95);
  });

  it('a local GeminiRateLimitError from the port is rethrown as is', async () => {
    const local = new GeminiRateLimitError('embedding', 1000);
    port.embedDocument.mockRejectedValue(local);
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    await expect(service.generateEmbedding('x')).rejects.toBe(local);
    errSpy.mockRestore();
  });

  it('a RateLimited EmbeddingError becomes a GeminiRateLimitError carrying retryAfterMs', async () => {
    port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { retryAfterMs: 4200 }));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    const error = await service.generateEmbedding('x').then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(GeminiRateLimitError);
    expect((error as GeminiRateLimitError).retryAfterMs).toBe(4200);
    expect((error as GeminiRateLimitError).resourceType).toBe('embedding');
    errSpy.mockRestore();
  });

  it('a status 429 EmbeddingError is also recognised as rate limited', async () => {
    port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { httpStatus: 429 }));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    await expect(service.generateEmbedding('x')).rejects.toBeInstanceOf(GeminiRateLimitError);
    errSpy.mockRestore();
  });

  it('generateEmbedding rethrows generic errors as a safe fixed-message error', async () => {
    port.embedDocument.mockRejectedValue(new Error('network down'));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    // ALY-36.10 (AC-32): the upstream message is no longer propagated; only the class/status is.
    await expect(service.generateEmbedding('x')).rejects.toThrow('Embedding generation failed (Error)');
    errSpy.mockRestore();
  });

  it('an InvalidVector EmbeddingError is propagated as a safe error and never cached', async () => {
    port.embedDocument.mockRejectedValueOnce(new EmbeddingError('InvalidVector'));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    await expect(service.generateEmbedding('bad')).rejects.toThrow(
      'Embedding generation failed (EmbeddingError code=InvalidVector)',
    );
    await expect(service.generateEmbedding('bad')).resolves.toBeDefined();
    expect(port.embedDocument).toHaveBeenCalledTimes(2);
    errSpy.mockRestore();
  });

  it('batchGenerateEmbeddings logs and rethrows on batch failure', async () => {
    port.embedDocuments.mockRejectedValue(new Error('batch failed'));
    jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    // ALY-36.10 (AC-32): the upstream message is no longer propagated; only the class/status is.
    await expect(service.batchGenerateEmbeddings(['a', 'b'])).rejects.toThrow(
      'Batch embedding generation failed (Error)',
    );
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('generateQueryEmbedding sends the query intent and generateDocumentEmbedding the document intent', async () => {
    const q = await service.generateQueryEmbedding('q1');
    expect(q).toHaveLength(768);
    expect(port.embedDocument).toHaveBeenLastCalledWith('q1', { intent: 'search_query' });

    const d = await service.generateDocumentEmbedding('doc body');
    expect(d).toHaveLength(768);
    expect(port.embedDocument).toHaveBeenLastCalledWith('doc body', { intent: 'document' });
  });

  it('batchGenerateEmbeddings does not delay after the final batch', async () => {
    port.embedDocuments.mockResolvedValue([result(1)]);
    const delaySpy = jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

    await service.batchGenerateEmbeddings(['only-one']);

    expect(port.embedDocuments).toHaveBeenCalledTimes(1);
    expect(delaySpy).not.toHaveBeenCalled();
    delaySpy.mockRestore();
  });

  it('batchGenerateEmbeddings delays between batches', async () => {
    port.embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => result(1)));
    const delaySpy = jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);

    await service.batchGenerateEmbeddings(Array.from({ length: 101 }, (_, i) => `t${i}`));

    expect(port.embedDocuments).toHaveBeenCalledTimes(3);
    expect(delaySpy).toHaveBeenCalledTimes(2);
    expect(delaySpy).toHaveBeenCalledWith(35000);
  });

  it('batchGenerateEmbeddings maps a rate limit in a batch to GeminiRateLimitError', async () => {
    port.embedDocuments.mockRejectedValue(new EmbeddingError('RateLimited', { httpStatus: 429 }));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    await expect(service.batchGenerateEmbeddings(['a', 'b'])).rejects.toBeInstanceOf(GeminiRateLimitError);
    errSpy.mockRestore();
  });

  it('searchSimilar uses default memories table when tables omitted', async () => {
    repository.searchSimilar.mockResolvedValue([]);

    await service.searchSimilar('user-1', 'tenant-1', {
      query: 'hello',
      limit: 3,
      threshold: 0.5,
    });

    expect(repository.searchSimilar).toHaveBeenCalledWith(
      'user-1',
      'tenant-1',
      expect.any(String),
      [SearchableTable.MEMORIES],
      3,
      0.5,
      'v1',
      [],
    );
  });

  it('checkRateLimit allows traffic after sliding window advances', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
    const uid = 'slide-user';
    for (let i = 0; i < 60; i++) {
      service.checkRateLimit(uid);
    }
    expect(() => service.checkRateLimit(uid)).toThrow(/rate limit exceeded/i);

    jest.advanceTimersByTime(61_000);
    expect(() => service.checkRateLimit(uid)).not.toThrow();

    jest.useRealTimers();
  });

  describe('B1: status propagation the api-catalog retry loop depends on', () => {
    const quiet = () => jest.spyOn(Logger.prototype, 'error').mockImplementation();

    it('single path: RateLimited with httpStatus 429 is a GeminiRateLimitError with .status 429 and retryAfterMs', async () => {
      port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { httpStatus: 429, retryAfterMs: 4200 }));
      const spy = quiet();
      const error = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(GeminiRateLimitError);
      expect((error as { status?: number }).status).toBe(429);
      expect((error as GeminiRateLimitError).retryAfterMs).toBe(4200);
      spy.mockRestore();
    });

    it('batch path: RateLimited with httpStatus 429 is a GeminiRateLimitError with .status 429 and retryAfterMs', async () => {
      port.embedDocuments.mockRejectedValue(new EmbeddingError('RateLimited', { httpStatus: 429, retryAfterMs: 900 }));
      const spy = quiet();
      const error = await service.batchGenerateEmbeddings(['a']).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(GeminiRateLimitError);
      expect((error as { status?: number }).status).toBe(429);
      expect((error as GeminiRateLimitError).retryAfterMs).toBe(900);
      spy.mockRestore();
    });

    it('a local limiter rejection (no httpStatus) carries no status, as at base', async () => {
      port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { retryAfterMs: 10 }));
      const spy = quiet();
      const error = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(GeminiRateLimitError);
      expect((error as { status?: number }).status).toBeUndefined();
      spy.mockRestore();
    });

    it('a limiter-origin overload (queue_full / tenant_quota) becomes a 429 RateLimitedHttpException with Retry-After', async () => {
      const spy = quiet();
      for (const reason of ['queue_full', 'tenant_quota'] as const) {
        port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { retryAfterMs: 2500, reason }));
        const single = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
        expect(single).toBeInstanceOf(RateLimitedHttpException);
        expect((single as RateLimitedHttpException).getStatus()).toBe(429);
        expect((single as RateLimitedHttpException).headers['Retry-After']).toBe('3');
      }
      port.embedDocuments.mockRejectedValue(new EmbeddingError('RateLimited', { retryAfterMs: 900, reason: 'queue_full' }));
      const batch = await service.batchGenerateEmbeddings(['a']).then(() => null, (e: unknown) => e);
      expect(batch).toBeInstanceOf(RateLimitedHttpException);
      spy.mockRestore();
    });

    it('the enforced tenant-cap 429 survives the service layer unmapped; the background deferral keeps its old mapping (ALY-223.5)', async () => {
      const spy = quiet();
      const cap = new TenantEmbeddingCapHttpException('Your organization reached its daily embeddings limit (5 tokens).');
      port.embedDocument.mockRejectedValue(cap);
      port.embedDocuments.mockRejectedValue(cap);
      await expect(service.generateEmbedding('x')).rejects.toBe(cap);
      await expect(service.batchGenerateEmbeddings(['a'])).rejects.toBe(cap);
      port.embedDocument.mockRejectedValue(
        new EmbeddingError('RateLimited', { retryAfterMs: 5000, reason: 'tenant_daily_cap' }),
      );
      const deferred = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
      expect(deferred).toBeInstanceOf(GeminiRateLimitError);
      expect(deferred).not.toBeInstanceOf(TenantEmbeddingCapHttpException);
      // ALY-377: the catalog import tells this refusal from a provider 429.
      port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { httpStatus: 429, retryAfterMs: 5000 }));
      const provider = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
      expect([cap, deferred, provider, new Error('x')].map(isAiBudgetRefusal)).toEqual([true, true, false, false]);
      spy.mockRestore();
    });

    it('a PROVIDER 429 keeps the GeminiRateLimitError mapping, not the HTTP overload one', async () => {
      port.embedDocument.mockRejectedValue(new EmbeddingError('RateLimited', { httpStatus: 429, retryAfterMs: 10 }));
      const spy = quiet();
      const error = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(GeminiRateLimitError);
      expect(error).not.toBeInstanceOf(RateLimitedHttpException);
      expect((error as { status?: number }).status).toBe(429);
      spy.mockRestore();
    });

    it('Unavailable with httpStatus 503 propagates .status 503 (single and batch)', async () => {
      port.embedDocument.mockRejectedValue(new EmbeddingError('Unavailable', { httpStatus: 503 }));
      port.embedDocuments.mockRejectedValue(new EmbeddingError('Unavailable', { httpStatus: 503 }));
      const spy = quiet();
      const single = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);
      const batch = await service.batchGenerateEmbeddings(['a']).then(() => null, (e: unknown) => e);
      expect((single as { status?: number }).status).toBe(503);
      expect((batch as { status?: number }).status).toBe(503);
      spy.mockRestore();
    });
  });

  describe('closed kind and status are logged and propagated, nothing else', () => {
    it('a hostile EmbeddingError message/cause never reaches the log or the thrown error', async () => {
      const hostile = Object.assign(new EmbeddingError('Unavailable', { httpStatus: 502 }), {
        message: 'HOSTILE-MESSAGE secret memory text sk-FAKE',
        cause: 'HOSTILE-CAUSE',
        stack: 'HOSTILE-STACK',
      });
      port.embedDocument.mockRejectedValue(hostile);
      const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      const error = await service.generateEmbedding('x').then(() => null, (e: unknown) => e);

      const logged = spy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('kind=Unavailable');
      expect(logged).toContain('status=502');
      expect(String((error as Error).message)).toContain('Unavailable');
      for (const text of [logged, JSON.stringify(error, Object.getOwnPropertyNames(error as object))]) {
        expect(text).not.toContain('HOSTILE');
        expect(text).not.toContain('sk-FAKE');
      }
      spy.mockRestore();
    });
  });

  describe('missing provider key (one warning per process)', () => {
    it('warns once, naming only the variable, across many NotConfigured calls', async () => {
      let Service: typeof EmbeddingsService;
      let Err: typeof EmbeddingError;
      let IsolatedLogger: typeof Logger;
      jest.isolateModules(() => {
        IsolatedLogger = require('@nestjs/common').Logger;
        Service = require('../../../../modules/embeddings/embeddings.service').EmbeddingsService;
        Err = require('../../../../modules/llm/ports/embedding.port').EmbeddingError;
      });
      const fresh = new Service!(
        repository as never,
        { embedDocument: jest.fn().mockRejectedValue(new Err!('NotConfigured', { reason: 'missing_api_key' })) } as never,
      );
      const warn = jest.spyOn(IsolatedLogger!.prototype, 'warn').mockImplementation();
      const err = jest.spyOn(IsolatedLogger!.prototype, 'error').mockImplementation();

      const outcomes: unknown[] = [];
      for (let i = 0; i < 5; i++) {
        outcomes.push(await fresh.generateEmbedding(`t${i}`).then(() => null, (e: unknown) => e));
      }

      // every call still logs its own failure and rejects with a safe error
      expect(err.mock.calls.filter((c) => String(c[0]).includes('Failed to generate embedding'))).toHaveLength(5);
      expect(outcomes.every((e) => e instanceof Error)).toBe(true);

      const keyWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('GOOGLE_AI_API_KEY'));
      expect(keyWarnings).toHaveLength(1);
      warn.mockRestore();
      err.mockRestore();
    });
  });

  // AC-24 / D-27: the single named seam for the memory-search query embedding.
  // The benchmark has not been run, so the DOCUMENT task type is kept (D-04).
  describe('embedQuery (AC-24 seam)', () => {
    it('the chosen memory query task type is the DOCUMENT type until the report adopts the query type', () => {
      expect(MEMORY_QUERY_TASK_TYPE).toBe(EmbeddingTaskType.RETRIEVAL_DOCUMENT);
    });

    it('embedQuery goes through port.embedQuery with the DOCUMENT intent today and returns the vector', async () => {
      port.embedQuery.mockResolvedValue(result(3));

      const vector = await service.embedQuery('find me');

      expect(vector).toHaveLength(768);
      expect(vector[0]).toBe(3);
      expect(port.embedQuery).toHaveBeenCalledTimes(1);
      expect(port.embedQuery).toHaveBeenCalledWith('find me', { intent: 'document' });
      expect(port.embedDocument).not.toHaveBeenCalled();
    });

    it('embedQuery passes signal, timeout and context to the port', async () => {
      const signal = new AbortController().signal;
      await service.embedQuery('find me', { signal, timeoutMs: 500, context: { tenantId: 't-1' } });
      expect(port.embedQuery).toHaveBeenCalledWith('find me', {
        signal,
        timeoutMs: 500,
        context: { tenantId: 't-1' },
        intent: 'document',
      });
    });

    it('the document path keeps the DOCUMENT intent, and generateQueryEmbedding keeps its QUERY intent', async () => {
      await service.generateDocumentEmbedding('doc');
      expect(port.embedDocument).toHaveBeenLastCalledWith('doc', { intent: 'document' });

      await service.generateQueryEmbedding('other query');
      expect(port.embedDocument).toHaveBeenLastCalledWith('other query', { intent: 'search_query' });
    });

    it('switching the query task type changes only what embedQuery sends (a future switch is one line)', async () => {
      (service as unknown as { queryTaskType: EmbeddingTaskType }).queryTaskType =
        EmbeddingTaskType.RETRIEVAL_QUERY;

      await service.embedQuery('switched');
      expect(port.embedQuery).toHaveBeenLastCalledWith('switched', { intent: 'search_query' });

      await service.generateDocumentEmbedding('still a document');
      expect(port.embedDocument).toHaveBeenLastCalledWith('still a document', { intent: 'document' });
    });

    it('embedQuery keeps the safe error contract: no upstream text in the error', async () => {
      port.embedQuery.mockRejectedValue(new Error('upstream quoted: my secret memory text'));
      const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      const error = await service.embedQuery('secret').then(
        () => null,
        (e: Error) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).not.toContain('my secret memory text');
      errSpy.mock.calls.forEach((c) => expect(String(c[0])).not.toContain('my secret memory text'));
      errSpy.mockRestore();
    });
  });
});
