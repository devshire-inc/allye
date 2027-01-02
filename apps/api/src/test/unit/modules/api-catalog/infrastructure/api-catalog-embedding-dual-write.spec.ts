import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import {
  ApiCatalogRepository,
  ExtractedEndpoint,
  buildApiEndpointEmbeddingText,
} from '../../../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { EmbeddingsService } from '../../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { EMBEDDING_PORT } from '../../../../../modules/llm/ports/embedding.port.js';
import { TenantEmbeddingCapHttpException } from '../../../../../modules/llm/infrastructure/ai-budget.js';
import { LLM_CONFIG } from '../../../../../modules/llm/llm.config.js';
import { Logger } from '@nestjs/common';
import {
  EmbeddingError,
  EmbeddingVersionUnavailableError,
} from '../../../../../modules/llm/ports/embedding.port.js';

const VERSION_ID = 'ver-001';
const vec = (n: number, base = 0.1) => Array.from({ length: n }, (_, i) => base + i * 1e-6);
const V1 = { embedding: vec(768), model: 'gemini-embedding-001', dimensions: 768 };
const V2 = { embedding: vec(768, 0.5), model: 'or:qwen/qwen3-embedding-8b', dimensions: 768 };

const endpoints: ExtractedEndpoint[] = [
  { path: '/users', method: 'get', summary: 'List users', tags: ['users'], deprecated: false },
];

// A tagged-template call may nest Prisma.Sql fragments (Prisma flattens them
// before execution): expand them so assertions see the final text and values.
type SqlLike = { strings: string[]; values: unknown[] };
const isSql = (v: unknown): v is SqlLike =>
  typeof v === 'object' && v !== null && Array.isArray((v as SqlLike).strings) && Array.isArray((v as SqlLike).values);
const flatten = (strings: readonly string[], values: unknown[]): { sql: string; values: unknown[] } => {
  let sql = strings[0];
  const out: unknown[] = [];
  values.forEach((v, i) => {
    if (isSql(v)) {
      const inner = flatten(v.strings, v.values);
      sql += inner.sql;
      out.push(...inner.values);
    } else {
      sql += '?';
      out.push(v);
    }
    sql += strings[i + 1];
  });
  return { sql, values: out };
};
const sqlOf = (call: unknown[]): string => flatten(call[0] as string[], call.slice(1)).sql;
const valuesOf = (call: unknown[]): unknown[] => flatten(call[0] as string[], call.slice(1)).values;

describe('ApiCatalogRepository endpoint embedding dual-write (ALY-38.10)', () => {
  let repository: ApiCatalogRepository;
  const prisma = {
    apiEndpointEmbedding: { createMany: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    apiVersion: { findUnique: jest.fn(), update: jest.fn() },
    $executeRaw: jest.fn(),
  };
  const embeddings = {
    batchGenerateEmbeddings: jest.fn(),
    batchGenerateEmbeddingsV2Preflip: jest.fn(),
    formatEmbeddingForPg: jest.fn((v: number[]) => `[${v.join(',')}]`),
    recordV2WriteFailure: jest.fn(),
  };
  let v1Impl: () => Promise<unknown>;
  let v2Impl: () => Promise<unknown>;

  const run = async (context?: { tenantId: string; userId: string }) => {
    await repository.createEndpointEmbeddings(VERSION_ID, endpoints, context);
    await new Promise((r) => setTimeout(r, 50));
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    v1Impl = async () => [V1];
    v2Impl = async () => [V2];
    prisma.apiEndpointEmbedding.findMany.mockResolvedValue([{ id: 'emb-1', path: '/users', method: 'get' }]);
    prisma.$executeRaw.mockResolvedValue(1);
    embeddings.batchGenerateEmbeddings.mockImplementation(async () => v1Impl());
    embeddings.batchGenerateEmbeddingsV2Preflip.mockImplementation(async () => v2Impl());
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiCatalogRepository,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingsService, useValue: embeddings },
      ],
    }).compile();
    repository = module.get(ApiCatalogRepository);
  });

  it('writes v1 and v2 in ONE statement with bound vectors and labels', async () => {
    await run({ tenantId: 't-1', userId: 'u-1' });

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$executeRaw.mock.calls[0];
    const sql = sqlOf(call);
    expect(sql).toMatch(/embedding_v2\s*=\s*\?::vector/);
    expect(sql).toMatch(/embedding_model_v2\s*=\s*\?/);
    expect(sql).toMatch(/embedded_at_v2\s*=\s*now\(\)/i);
    const values = valuesOf(call);
    expect(values).toContain(V1.model);
    expect(values).toContain(V2.model);
    expect(values).toContain(`[${V2.embedding.join(',')}]`);
    expect(values).toContain('emb-1');
    expect(embeddings.recordV2WriteFailure).not.toHaveBeenCalled();
  });

  it('runs the v1 batch unchanged and the bounded v2 leg with the same texts and context', async () => {
    await run({ tenantId: 't-1', userId: 'u-1' });
    expect(embeddings.batchGenerateEmbeddings).toHaveBeenCalledTimes(1);
    expect(embeddings.batchGenerateEmbeddingsV2Preflip).toHaveBeenCalledTimes(1);
    const v1 = embeddings.batchGenerateEmbeddings.mock.calls[0];
    const v2 = embeddings.batchGenerateEmbeddingsV2Preflip.mock.calls[0];
    expect(v1[2]).toEqual({ context: { tenantId: 't-1', userId: 'u-1', background: true } });
    expect(v2[0]).toEqual(v1[0]);
    expect(v2[1]).toBe(v1[1]);
    expect(v2[2]).toEqual({ context: { tenantId: 't-1', userId: 'u-1', background: true } });
  });

  it('v2 leg unavailable/failed/timed out (service resolves null): v1 only, v2 NULL, no double count', async () => {
    v2Impl = async () => null;
    await run();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$executeRaw.mock.calls[0];
    expect(sqlOf(call)).toMatch(/embedding_v2\s*=\s*NULL/i);
    expect(valuesOf(call)).toContain(V1.model);
    expect(embeddings.recordV2WriteFailure).not.toHaveBeenCalled();
  });

  it('a v2 leg that unexpectedly rejects never fails v1; counted as Error', async () => {
    v2Impl = async () => {
      throw new Error('leak-me-not');
    };
    await run();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toMatch(/embedding_v2\s*=\s*NULL/i);
    expect(embeddings.recordV2WriteFailure).toHaveBeenCalledWith('Error');
  });

  it.each([
    ['blank label', { ...V2, model: '  ' }],
    ['51-char label', { ...V2, model: 'x'.repeat(51) }],
    ['wrong dimension', { ...V2, embedding: vec(3) }],
  ])('unusable v2 result (%s): v2 NULL, v1 written, counted UnusableResult', async (_n, bad) => {
    v2Impl = async () => [bad];
    await run();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$executeRaw.mock.calls[0];
    expect(sqlOf(call)).toMatch(/embedding_v2\s*=\s*NULL/i);
    expect(valuesOf(call)).toContain(V1.model);
    expect(valuesOf(call)).not.toContain(bad.model);
    expect(embeddings.recordV2WriteFailure).toHaveBeenCalledWith('UnusableResult');
  });

  it('v2 returning fewer vectors than texts counts as unusable for the missing row', async () => {
    v2Impl = async () => [];
    await run();
    expect(embeddings.recordV2WriteFailure).toHaveBeenCalledWith('UnusableResult');
    expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toMatch(/embedding_v2\s*=\s*NULL/i);
  });

  it('v1 failure keeps today behavior: nothing written, error logged after retries', async () => {
    v1Impl = async () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    };
    const err = jest.spyOn(console, 'error').mockImplementation();
    const delay = jest
      .spyOn(repository as unknown as { delay: (ms: number) => Promise<void> }, 'delay')
      .mockResolvedValue(undefined);
    try {
      await run();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(delay).toHaveBeenCalled();
    } finally {
      err.mockRestore();
      delay.mockRestore();
    }
  });

  it('ALY-377 BR-06: the daily AI budget refuses: the import stops at that batch, without a wait or a retry', async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ path: `/r/${i}`, method: 'get', tags: [], deprecated: false }));
    prisma.apiEndpointEmbedding.findMany.mockResolvedValue(many.map((e, i) => ({ id: `emb-${i}`, path: e.path, method: e.method })));
    embeddings.batchGenerateEmbeddings
      .mockImplementationOnce(async (texts: string[]) => texts.map(() => V1))
      .mockRejectedValue(new TenantEmbeddingCapHttpException(new Date()));
    const log = jest.spyOn(console, 'log').mockImplementation();
    const err = jest.spyOn(console, 'error').mockImplementation();
    const delay = jest
      .spyOn(repository as unknown as { delay: (ms: number) => Promise<void> }, 'delay')
      .mockResolvedValue(undefined);
    try {
      await repository.createEndpointEmbeddings(VERSION_ID, many, { tenantId: 't-1', userId: 'u-1' });
      await new Promise((r) => setTimeout(r, 50));
      expect(embeddings.batchGenerateEmbeddings).toHaveBeenCalledTimes(2);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(50);
      expect(delay.mock.calls).toEqual([[2000]]); // the pause between two batches only
      expect(err).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join()).not.toContain('All embeddings generated');
    } finally {
      [log, err, delay].forEach((spy) => spy.mockRestore());
    }
  });

  describe('text change (updateEndpointInSpec)', () => {
    const arrange = () => {
      const spec = { openapi_spec: { paths: { '/users': { get: { summary: 'Old' } } } } };
      prisma.apiVersion.findUnique.mockResolvedValue(spec);
      prisma.apiVersion.update.mockResolvedValue(spec);
    };

    it('nulls v2 in the same statement that changes the text, v1 vector untouched', async () => {
      arrange();
      await repository.updateEndpointInSpec(VERSION_ID, '/users', 'GET', {
        summary: 'New',
        description: 'New description',
        tags: ['a', 'b'],
      });
      expect(prisma.apiEndpointEmbedding.updateMany).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      const call = prisma.$executeRaw.mock.calls[0];
      const sql = sqlOf(call);
      expect(sql).toMatch(/UPDATE api_endpoint_embeddings/);
      expect(sql).toMatch(/summary\s*=\s*\?/);
      expect(sql).toMatch(/tags\s*=\s*\?/);
      expect(sql).toMatch(/description\s*=\s*\?/);
      expect(sql).toMatch(/embedding_v2\s*=\s*NULL/i);
      expect(sql).toMatch(/embedding_model_v2\s*=\s*NULL/i);
      expect(sql).toMatch(/embedded_at_v2\s*=\s*NULL/i);
      expect(sql).not.toMatch(/\bembedding\s*=\s*NULL/i);
      const values = valuesOf(call);
      // Exact bound values in statement order: SET (summary, description, tags), then WHERE (version_id, path, method).
      expect(values).toEqual(['New', 'New description', ['a', 'b'], VERSION_ID, '/users', 'get']);
      expect(sql).toMatch(/WHERE version_id = \?\s+AND path = \?\s+AND method = \?/);
    });

    it('does not touch the row when no embedded-text field changes', async () => {
      arrange();
      await repository.updateEndpointInSpec(VERSION_ID, '/users', 'GET', { deprecated: true });
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.apiEndpointEmbedding.updateMany).not.toHaveBeenCalled();
    });
  });

  it('omits description from the SET list when it is not provided', async () => {
    const spec = { openapi_spec: { paths: { '/users': { get: {} } } } };
    prisma.apiVersion.findUnique.mockResolvedValue(spec);
    prisma.apiVersion.update.mockResolvedValue(spec);
    await repository.updateEndpointInSpec(VERSION_ID, '/users', 'GET', { summary: 'Only' });
    const sql = sqlOf(prisma.$executeRaw.mock.calls[0]);
    expect(sql).not.toMatch(/description\s*=/);
    expect(sql).toMatch(/embedding_v2\s*=\s*NULL/i);
  });

  describe('buildApiEndpointEmbeddingText', () => {
    it('is pure and deterministic with the historical format', () => {
      const ep: ExtractedEndpoint = {
        path: '/users',
        method: 'get',
        summary: 'List users',
        description: 'All of them',
        operationId: 'listUsers',
        tags: ['a', 'b'],
        deprecated: false,
      };
      const expected = 'GET /users\nList users\nAll of them\nTags: a, b\nOperation: listUsers';
      expect(buildApiEndpointEmbeddingText(ep)).toBe(expected);
      expect(buildApiEndpointEmbeddingText({ ...ep })).toBe(expected);
      expect(buildApiEndpointEmbeddingText({ path: '/x', method: 'post', tags: [], deprecated: false })).toBe(
        'POST /x',
      );
    });
  });

  describe('source safety', () => {
    const src = readFileSync(
      join(__dirname, '../../../../../modules/api-catalog/infrastructure/api-catalog.repository.ts'),
      'utf8',
    );
    it('uses no unsafe raw API and no template interpolation of column names', () => {
      expect(src).not.toMatch(/\$executeRawUnsafe|\$queryRawUnsafe|Prisma\.raw\(/);
      expect(src).not.toMatch(/SET[^`]*\$\{[^}]*column/i);
    });
  });
});

describe('ApiCatalogRepository + real EmbeddingsService v2 pre-flip bound (ALY-38.10, D-62)', () => {
  const SUB = 3000;
  const prisma = {
    apiEndpointEmbedding: { createMany: jest.fn(), findMany: jest.fn() },
    $executeRaw: jest.fn(),
  };
  let service: EmbeddingsService;
  let repo: ApiCatalogRepository;
  let v2: (o: { signal?: AbortSignal }) => Promise<unknown>;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(console, 'log').mockImplementation();
    prisma.apiEndpointEmbedding.findMany.mockResolvedValue([{ id: 'emb-1', path: '/users', method: 'get' }]);
    prisma.$executeRaw.mockResolvedValue(1);
    const port = {
      embedDocuments: jest.fn(async (texts: string[], o: { version?: string; signal?: AbortSignal }) =>
        o.version === 'v2'
          ? (v2(o) as Promise<unknown>)
          : texts.map(() => ({ vector: V1.embedding, model: V1.model, dimensions: 768 })),
      ),
      embedDocument: jest.fn(),
      embedQuery: jest.fn(),
    };
    const module = await Test.createTestingModule({
      providers: [
        EmbeddingsService,
        ApiCatalogRepository,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingsRepository, useValue: {} },
        { provide: EMBEDDING_PORT, useValue: port },
        { provide: LLM_CONFIG, useValue: { limits: { embeddingBoundMs: 8000, embeddingV2PreflipBoundMs: SUB } } },
      ],
    }).compile();
    service = module.get(EmbeddingsService);
    repo = module.get(ApiCatalogRepository);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const start = async () => {
    await repo.createEndpointEmbeddings(VERSION_ID, endpoints);
    await jest.advanceTimersByTimeAsync(0);
  };

  it('v2 hangs: v1 UPDATE happens at the sub-bound with v2 NULL, counter +1, no timers left', async () => {
    v2 = () => new Promise(() => undefined);
    await start();
    await jest.advanceTimersByTimeAsync(SUB - 1);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$executeRaw.mock.calls[0];
    expect(sqlOf(call)).toMatch(/embedding_v2\s*=\s*NULL/i);
    expect(valuesOf(call)).toContain(V1.model);
    expect(service.getV2WriteFailureCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(5000);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('v1 rejects at once while v2 hangs: the retry path is reached without waiting for v2; v2 counted once; no timers left', async () => {
    v2 = () => new Promise(() => undefined);
    const v1Fail = jest.fn();
    const port = (service as unknown as { embeddingPort: { embedDocuments: jest.Mock } }).embeddingPort;
    const original = port.embedDocuments.getMockImplementation()!;
    let v1Calls = 0;
    port.embedDocuments.mockImplementation(async (texts: string[], o: { version?: string }) => {
      if (o.version === 'v2') return original(texts, o);
      v1Calls += 1;
      v1Fail();
      if (v1Calls === 1) throw Object.assign(new Error('boom'), { status: 500 });
      return original(texts, o);
    });
    const delay = jest
      .spyOn(repo as unknown as { delay: (ms: number) => Promise<void> }, 'delay')
      .mockImplementation((ms) => new Promise((r) => setTimeout(r, ms)));
    await start();
    await jest.advanceTimersByTimeAsync(0);
    // v1 failed immediately; the retry wait (5s) was entered long before v2's bound (3s)... at t=0.
    expect(delay).toHaveBeenCalledWith(5000);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(service.getV2WriteFailureCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(SUB);
    expect(service.getV2WriteFailureCount()).toBe(1); // v2 timed out once, under its own bound
    await jest.advanceTimersByTimeAsync(5000);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1); // retry: v1 written, v2 NULL
    expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toMatch(/embedding_v2\s*=\s*NULL/i);
    expect(service.getV2WriteFailureCount()).toBe(1); // still once (leg kept across retries)
    expect(v1Calls).toBe(2);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('v2 not configured: v1 UPDATE immediately, silent', async () => {
    v2 = async () => {
      throw new EmbeddingVersionUnavailableError('v2');
    };
    await start();
    await jest.advanceTimersByTimeAsync(0);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(sqlOf(prisma.$executeRaw.mock.calls[0])).toMatch(/embedding_v2\s*=\s*NULL/i);
    expect(service.getV2WriteFailureCount()).toBe(0);
  });

  it('v2 ok: v1 and v2 land together with the v2 label', async () => {
    v2 = async () => [{ vector: V2.embedding, model: V2.model, dimensions: 768 }];
    await start();
    await jest.advanceTimersByTimeAsync(0);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$executeRaw.mock.calls[0];
    expect(sqlOf(call)).toMatch(/embedding_v2\s*=\s*\?::vector/);
    expect(valuesOf(call)).toEqual(expect.arrayContaining([V1.model, V2.model]));
    expect(service.getV2WriteFailureCount()).toBe(0);
  });
});
