import { Test } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { ApiCatalogRepository } from '../../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EMBEDDING_THRESHOLDS } from '../../../../modules/embeddings/embedding-thresholds.js';

/**
 * ALY-38.5 (AC-07, AC-10, AC-13, D-04): api-catalog semantic search reads the
 * column of ONE version, with that version's threshold, and logs excluded
 * NULL-v2 rows (throttled, off the response path).
 */
const sqlOf = (q: Prisma.Sql) => ({
  text: (q.strings as string[]).join('?').replace(/\s+/g, ' '),
  values: q.values as unknown[],
});

async function build(active: 'v1' | 'v2' | undefined) {
  const countSql: string[] = [];
  let countRows: unknown = [{ n: 0 }];
  const stmts: Array<{ text: string; values: unknown[] }> = [];
  const prisma = {
    $queryRaw: jest.fn(async (first: any, ...rest: any[]) => {
      // Tagged template (strings array + values) or a Prisma.Sql object.
      const q: Prisma.Sql = Array.isArray(first)
        ? (Prisma.sql(first as unknown as TemplateStringsArray, ...rest) as Prisma.Sql)
        : first;
      const s = sqlOf(q);
      if (/^\s*SELECT count\(\*\)::int AS n/.test(s.text)) {
        countSql.push(s.text);
        return countRows;
      }
      stmts.push(s);
      if (/COUNT\(/.test(s.text)) return [{ count: BigInt(0) }];
      return [];
    }),
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
  } as any;
  const embeddings: Record<string, unknown> = {
    batchGenerateEmbeddings: jest.fn(),
    formatEmbeddingForPg: jest.fn(),
    batchGenerateEmbeddingsV2Preflip: jest.fn(),
    recordV2WriteFailure: jest.fn(),
  };
  if (active) embeddings.activeVersion = active;
  const module = await Test.createTestingModule({
    providers: [
      ApiCatalogRepository,
      { provide: PrismaService, useValue: prisma },
      { provide: EmbeddingsService, useValue: embeddings },
    ],
  }).compile();
  return {
    repo: module.get(ApiCatalogRepository),
    stmts,
    countSql,
    setCount: (rows: unknown) => {
      countRows = rows;
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));
const opts = {
  limit: 10,
  offset: 0,
  visibility: { userId: 'u-1', teamIds: ['t-1'], hasManagePermission: false },
};

describe('api-catalog version-aware search (ALY-38.5)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['semanticSearchEndpoints', 'v1', 'e.embedding', 'embedding_v2'],
    ['semanticSearchEndpoints', 'v2', 'e.embedding_v2', 'e.embedding '],
    ['semanticSearchApis', 'v1', 'e.embedding', 'embedding_v2'],
    ['semanticSearchApis', 'v2', 'e.embedding_v2', 'e.embedding '],
  ] as const)('%s with active %s reads %s and requires it IS NOT NULL', async (method, active, col, forbidden) => {
    const { repo, stmts } = await build(active);
    await (repo as any)[method]('tenant-1', [0.1, 0.2], opts);
    expect(stmts.length).toBe(2); // rows + count
    for (const s of stmts) {
      expect(s.text).toContain(`${col} IS NOT NULL`);
      expect(s.text).toContain(`${col} <=>`);
      expect(s.text).not.toContain(forbidden);
    }
  });

  it('absent accessor (older seam) is v1', async () => {
    const { repo, stmts } = await build(undefined);
    await repo.semanticSearchEndpoints('tenant-1', [0.1], opts);
    expect(stmts[0].text).toContain('e.embedding IS NOT NULL');
  });

  describe('thresholds per version (AC-07)', () => {
    beforeEach(() => {
      jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', { ...EMBEDDING_THRESHOLDS.v2, apiCatalog: 0.87 });
    });

    it.each(['semanticSearchEndpoints', 'semanticSearchApis'] as const)('%s default threshold is the version value; a caller value wins', async (method) => {
      const v2 = await build('v2');
      await v2.repo[method]('tenant-1', [0.1], opts);
      for (const s of v2.stmts) {
        expect(s.values).toContain(0.87);
        expect(s.values).not.toContain(0.7);
      }
      const v1 = await build('v1');
      await v1.repo[method]('tenant-1', [0.1], opts);
      for (const s of v1.stmts) {
        expect(s.values).toContain(0.7);
        expect(s.values).not.toContain(0.87);
      }
      const own = await build('v2');
      await own.repo[method]('tenant-1', [0.1], { ...opts, threshold: 0.4 });
      for (const s of own.stmts) {
        expect(s.values).toContain(0.4);
        expect(s.values).not.toContain(0.87);
      }
    });
  });

  describe('NULL-v2 exclusion log (AC-13)', () => {
    it('v2: one throttled count of embeddable endpoint rows without v2, off the response path', async () => {
      const b = await build('v2');
      b.setCount([{ n: 5 }]);
      await b.repo.semanticSearchEndpoints('tenant-1', [0.1], opts);
      await b.repo.semanticSearchApis('tenant-1', [0.1], opts);
      await flush();
      expect(b.countSql).toHaveLength(1);
      expect(b.countSql[0]).toContain('FROM api_endpoint_embeddings t');
      expect(b.countSql[0]).toContain('t.embedding_v2 IS NULL');
      expect(warn).toHaveBeenCalledWith('embedding.v2.null_rows_excluded table=api_endpoint_embeddings count=5');
    });

    it('v1: no count at all', async () => {
      const b = await build('v1');
      await b.repo.semanticSearchEndpoints('tenant-1', [0.1], opts);
      await flush();
      expect(b.countSql).toHaveLength(0);
    });
  });
});
