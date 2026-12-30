import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import {
  EmbeddingsRepository,
  EMBEDDING_DIMENSIONS,
  V2NullRowsMonitor,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { SearchableTable } from '../../../../modules/embeddings/dto/search-similar.dto.js';
import { EmbeddingTaskType } from '../../../../modules/embeddings/dto/generate-embedding.dto.js';
import {
  EMBEDDING_THRESHOLDS,
  thresholdsFor,
} from '../../../../modules/embeddings/embedding-thresholds.js';
import { EMBEDDING_PORT } from '../../../../modules/llm/ports/embedding.port.js';
import { LLM_CONFIG } from '../../../../modules/llm/llm.config.js';
import { createFakeEmbeddingPort } from '../../../mocks';

/**
 * ALY-38.5 / AC-07, AC-10, D-04, D-56: a search reads exactly ONE column and
 * ONE model version, and the thresholds are the ones of that version.
 */
const V1_MODEL = 'gemini-embedding-001';
const V2_MODEL = 'openrouter:qwen/qwen3-embedding-8b@768';
const vec = (first: number) =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? first : 0.5));
const out = (first: number, model: string) => ({ vector: vec(first), model, dimensions: 768 });

/** v1 vectors start with 1, v2 vectors start with 2 (a mix-up is visible in the SQL values). */
const versionedPort = () => {
  const port = createFakeEmbeddingPort();
  const impl = async (_t: string, o?: { version?: string }) =>
    o?.version === 'v2' ? out(2, V2_MODEL) : out(1, V1_MODEL);
  port.embedDocument.mockImplementation(impl);
  port.embedQuery.mockImplementation(impl);
  return port;
};

type Version = 'v1' | 'v2';
const V1_FIRST = '[1,';
const V2_FIRST = '[2,';

const sqlOf = (call: unknown[]) => {
  const q = call[0] as Prisma.Sql;
  return {
    text: (q.strings as string[]).join('?').replace(/\s+/g, ' '),
    values: q.values as unknown[],
  };
};

interface Ctx {
  service: EmbeddingsService;
  repo: EmbeddingsRepository;
  prisma: { $queryRaw: jest.Mock; $executeRaw: jest.Mock; $transaction: jest.Mock };
  /** Rows the NULL-v2 count statement returns; a function to simulate failure. */
  counts: { impl: () => Promise<unknown> };
  /** The count statements (`embedding_v2 IS NULL ...`) seen, in order. */
  countSql: string[];
  /** Statements run through $executeRaw (the SET LOCAL of the count transaction). */
  executed: string[];
  /** Search statements only. */
  searches: () => unknown[][];
  port: ReturnType<typeof versionedPort>;
}

async function build(active: Version | undefined): Promise<Ctx> {
  const counts = { impl: async (): Promise<unknown> => [{ n: 0 }] };
  const countSql: string[] = [];
  const executed: string[] = [];
  const isCount = (q: Prisma.Sql) => /^\s*SELECT count\(\*\)::int AS n/.test((q.strings as string[]).join(''));
  const prisma = {
    $queryRaw: jest.fn(async (q: Prisma.Sql) => {
      if (isCount(q)) {
        countSql.push((q.strings as string[]).join(''));
        return counts.impl();
      }
      return [];
    }),
    $executeRaw: jest.fn(async (q: Prisma.Sql) => {
      executed.push((q.strings as string[]).join('').trim());
      return 0;
    }),
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma)),
  } as any;
  const port = versionedPort();
  const providers: any[] = [
    EmbeddingsService,
    EmbeddingsRepository,
    { provide: PrismaService, useValue: prisma },
    { provide: EMBEDDING_PORT, useValue: port },
  ];
  if (active) {
    providers.push({
      provide: LLM_CONFIG,
      useValue: { embeddingActiveVersion: active, limits: undefined },
    });
  }
  const module: TestingModule = await Test.createTestingModule({ providers }).compile();
  return {
    service: module.get(EmbeddingsService),
    repo: module.get(EmbeddingsRepository),
    prisma,
    counts,
    countSql,
    executed,
    searches: () => prisma.$queryRaw.mock.calls.filter((c: unknown[]) => !isCount(c[0] as Prisma.Sql)),
    port,
  };
}

/** Every vector search entry point of the embeddings repository, driven through the service seams. */
const REPO_ENTRY_POINTS: Array<{
  name: string;
  column: string;
  tag: string;
  run: (c: Ctx, vector: string) => Promise<unknown>;
  defaultThreshold: 'memorySimilar' | 'teamSimilar' | 'memoriesLight';
}> = [
  {
    name: 'searchSimilarMemories',
    column: 'embedding',
    tag: 'embedding',
    defaultThreshold: 'memorySimilar',
    run: (c, v) => c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], v),
  },
  {
    name: 'searchSimilarInTeam',
    column: 'embedding',
    tag: 'embedding',
    defaultThreshold: 'teamSimilar',
    run: (c, v) => c.repo.searchSimilarInTeam('tenant-1', ['team-1'], 'team-1', v, 'mem-x'),
  },
  {
    name: 'searchMemoriesLight',
    column: 'embedding',
    tag: 'embedding',
    defaultThreshold: 'memoriesLight',
    run: (c, v) =>
      c.repo.searchMemoriesLight('u1', v, 10, undefined, false, [], null, 'tenant-1'),
  },
];

describe('version-aware search (ALY-38.5)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('single active-version accessor', () => {
    it('is v1 without a config and v2 only when the config says v2', async () => {
      expect((await build(undefined)).service.activeVersion).toBe('v1');
      expect((await build('v1')).service.activeVersion).toBe('v1');
      const v2 = await build('v2');
      expect(v2.service.activeVersion).toBe('v2');
      expect(v2.repo.activeVersion).toBe('v2');
    });
  });

  describe.each(['v1', 'v2'] as Version[])('active %s: query vector and column are the same version', (active) => {
    const firstOf = active === 'v2' ? V2_FIRST : V1_FIRST;

    it.each(REPO_ENTRY_POINTS)('$name: embeds the query and reads the column of $name for %s', async (ep) => {
      const c = await build(active);
      const embedding = await c.service.generateQueryEmbedding('what is the port?');
      const vector = c.service.formatEmbeddingForPg(embedding);
      expect(vector.startsWith(firstOf)).toBe(true);

      await ep.run(c, vector);

      const { text, values } = sqlOf(c.searches()[0]);
      const col = active === 'v2' ? 'embedding_v2' : 'embedding';
      expect(text).toContain(`${col} IS NOT NULL`);
      expect(text).toMatch(new RegExp(`${col} <=> \\?::vector`));
      // The other column never appears in the similarity expression or filter.
      const other = active === 'v2' ? /\bembedding <=>|\bembedding IS NOT NULL/ : /embedding_v2/;
      expect(text).not.toMatch(other);
      // The bound vector is the one of the active version.
      expect(values.filter((v) => typeof v === 'string' && v.startsWith('['))[0]).toMatch(
        new RegExp(`^\\${firstOf}`),
      );
    });

    it('service.searchSimilar embeds with the active version and searches its column', async () => {
      const c = await build(active);
      // Real repository below the service: the SQL carries column and vector.
      await c.service.searchSimilar('u1', 'tenant-1', {
        query: 'q',
        tables: ['memories'],
      });
      expect(c.port.embedDocument).toHaveBeenCalledTimes(1);
      const portOpts = c.port.embedDocument.mock.calls[0][1];
      expect(portOpts.version).toBe(active === 'v2' ? 'v2' : undefined);
      expect(portOpts.intent).toBe('search_query');
      expect(c.searches()).toHaveLength(1);
      for (const call of c.searches()) {
        const { text, values } = sqlOf(call);
        expect(text).toContain(active === 'v2' ? 'embedding_v2 IS NOT NULL' : 'embedding IS NOT NULL');
        expect(values.some((v) => typeof v === 'string' && v.startsWith(firstOf))).toBe(true);
      }
    });
  });

  describe('query embedding intent', () => {
    it('v2 embedQuery uses the search_query intent (instruction lives in the adapter), v1 keeps the document space (D-27)', async () => {
      const v2 = await build('v2');
      await v2.service.embedQuery('hello');
      expect(v2.port.embedQuery).toHaveBeenCalledWith('hello', { intent: 'search_query', version: 'v2' });

      const v1 = await build('v1');
      await v1.service.embedQuery('hello');
      expect(v1.port.embedQuery).toHaveBeenCalledWith('hello', { intent: 'document' });
    });

    it('an explicit version wins over the active one', async () => {
      const c = await build('v2');
      await c.service.generateQueryEmbedding('hello', { version: 'v1' });
      expect(c.port.embedDocument.mock.calls[0][1].version).toBe('v1');
    });

    it('generateEmbedding / generateDocumentEmbedding (write seams) stay on v1 unless asked', async () => {
      const c = await build('v2');
      await c.service.generateEmbedding('t');
      await c.service.generateDocumentEmbedding('t');
      for (const call of c.port.embedDocument.mock.calls) {
        expect(call[1].version).toBeUndefined();
      }
    });
  });

  describe('explicit version on the repository wins and selects the column', () => {
    it('v1 active, version v2 passed: column embedding_v2', async () => {
      const c = await build('v1');
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`, 10, 0.7, false, null, null, 'v2');
      expect(sqlOf(c.searches()[0]).text).toContain('embedding_v2 IS NOT NULL');
    });

    it.each(['embedding; DROP TABLE memories', 'V2', 'v3', '', null, 2])(
      'a version value that is not exactly "v1" or "v2" (%p) throws before any SQL',
      async (bad) => {
        const c = await build('v1');
        const v = `[${vec(1).join(',')}]`;
        const b = bad as unknown as 'v1';
        await expect(c.repo.searchSimilarMemories('u', 'tenant-1', [], v, 10, 0.7, false, null, null, b)).rejects.toThrow('invalid embedding version');
        await expect(c.repo.searchSimilarInTeam('tenant-1', ['t'], 't', v, 'm', 10, 0.6, b)).rejects.toThrow('invalid embedding version');
        await expect(
          c.repo.searchMemoriesLight('u', v, 10, 0.5, false, [], null, 't', [], b),
        ).rejects.toThrow('invalid embedding version');
        await expect(c.repo.searchSimilar('u', 't', v, [SearchableTable.MEMORIES], 5, 0.7, b)).rejects.toThrow(
          'invalid embedding version',
        );
        expect(c.prisma.$queryRaw).not.toHaveBeenCalled();
      },
    );
  });

  describe('thresholds are read per version (AC-07)', () => {
    // Distinct numbers so a v1 value applied to a v2 call is detected.
    const V2_TABLE = {
      ...EMBEDDING_THRESHOLDS.v2,
      memorySimilar: 0.81,
      teamSimilar: 0.82,
      memoriesLight: 0.83,
      apiCatalog: 0.85,
    };

    beforeEach(() => {
      jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', V2_TABLE);
    });

    it.each(REPO_ENTRY_POINTS)('$name default threshold: v2 call carries the v2 value, v1 call the v1 value', async (ep) => {
      const v2 = await build('v2');
      await ep.run(v2, `[${vec(2).join(',')}]`);
      const v2Values = sqlOf(v2.searches()[0]).values;
      expect(v2Values).toContain(V2_TABLE[ep.defaultThreshold]);
      expect(v2Values).not.toContain(EMBEDDING_THRESHOLDS.v1[ep.defaultThreshold]);

      const v1 = await build('v1');
      await ep.run(v1, `[${vec(1).join(',')}]`);
      const v1Values = sqlOf(v1.searches()[0]).values;
      expect(v1Values).toContain(EMBEDDING_THRESHOLDS.v1[ep.defaultThreshold]);
      expect(v1Values).not.toContain(V2_TABLE[ep.defaultThreshold]);
    });

    it('a caller-supplied threshold always wins', async () => {
      const c = await build('v2');
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`, 10, 0.33);
      const { values } = sqlOf(c.searches()[0]);
      expect(values).toContain(0.33);
      expect(values).not.toContain(V2_TABLE.memorySimilar);
    });

    it('service.searchSimilar default threshold is the active version value', async () => {
      const c = await build('v2');
      const spy = jest.spyOn(c.repo, 'searchSimilar').mockResolvedValue([]);
      await c.service.searchSimilar('u1', 'tenant-1', { query: 'q' });
      expect(spy.mock.calls[0][5]).toBe(V2_TABLE.memorySimilar);
    });

    it('service default uses the same helper as the controller for empty and memories table lists (A5)', async () => {
      const c = await build('v2');
      const spy = jest.spyOn(c.repo, 'searchSimilar').mockResolvedValue([]);
      await c.service.searchSimilar('u1', 'tenant-1', { query: 'q', tables: [] });
      await c.service.searchSimilar('u1', 'tenant-1', { query: 'q', tables: ['memories'] });
      expect(spy.mock.calls.map((x) => x[5])).toEqual([0.81, 0.81]);
    });

    it('the version of the query vector is passed explicitly to the repository (A3)', async () => {
      const v2 = await build('v2');
      const spy2 = jest.spyOn(v2.repo, 'searchSimilar').mockResolvedValue([]);
      await v2.service.searchSimilar('u1', 'tenant-1', { query: 'q' });
      expect(spy2.mock.calls[0][6]).toBe('v2');
      expect(v2.port.embedDocument.mock.calls[0][1].version).toBe('v2');
      const v1 = await build('v1');
      const spy1 = jest.spyOn(v1.repo, 'searchSimilar').mockResolvedValue([]);
      await v1.service.searchSimilar('u1', 'tenant-1', { query: 'q' });
      expect(spy1.mock.calls[0][6]).toBe('v1');
    });

    it('thresholdsFor follows the replaced table (the seam really is the table)', () => {
      expect(thresholdsFor('v2').memorySimilar).toBe(0.81);
      expect(thresholdsFor('v1').memorySimilar).toBe(0.7);
    });
  });

  describe('NULL-v2 exclusion log (AC-13)', () => {
    const flush = () => new Promise((r) => setImmediate(r));

    it('the count transaction carries an explicit timeout above its SET LOCAL', async () => {
      const c = await build('v2');
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`);
      await flush();
      expect(c.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(c.prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: 15000 });
      expect(c.executed).toContain('SET LOCAL statement_timeout = 5000');
    });

    it('v2: logs a throttled count of embeddable rows with NULL v2 per table, off the response path', async () => {
      const c = await build('v2');
      c.counts.impl = async () => [{ n: 7 }];
      const log = jest.spyOn(Logger.prototype, 'warn');
      const v = `[${vec(2).join(',')}]`;

      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], v);
      await flush();
      expect(log).toHaveBeenCalledWith('embedding.v2.null_rows_excluded table=memories count=7');
      const sql = c.countSql[0];
      expect(sql).toContain('FROM memories t');
      expect(sql).toContain('t.embedding_v2 IS NULL');

      // Throttled: a second search inside the window does not count again.
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], v);
      await c.repo.searchMemoriesLight('u1', v, 10, undefined, false, [], null, 'tenant-1');
      await flush();
      expect(c.countSql).toHaveLength(1);

    });

    it('each table has its own throttle window (exported V2NullRowsMonitor)', async () => {
      const c = await build('v2');
      c.counts.impl = async () => [{ n: 7 }];
      const log = jest.spyOn(Logger.prototype, 'warn');
      const monitor = new V2NullRowsMonitor(c.prisma, new Logger('V2NullRowsMonitorSpec'));

      monitor.note('memories');
      await flush();
      monitor.note('memories');
      await flush();
      expect(c.countSql).toHaveLength(1);

      monitor.note('api_endpoint_embeddings');
      await flush();
      expect(c.countSql).toHaveLength(2);
      expect(c.countSql[1]).toContain('FROM api_endpoint_embeddings t');
      expect(log).toHaveBeenCalledWith('embedding.v2.null_rows_excluded table=api_endpoint_embeddings count=7');
    });

    it('the count runs in a transaction with a literal 5 s LOCAL statement_timeout, before the count', async () => {
      const c = await build('v2');
      c.counts.impl = async () => [{ n: 1 }];
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`);
      await flush();
      expect(c.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(c.executed).toEqual(['SET LOCAL statement_timeout = 5000']);
      expect(c.countSql).toHaveLength(1);
    });

    it('in-flight guard: no second count (any table) while one is running; the next one runs after it settles', async () => {
      const c = await build('v2');
      let release!: () => void;
      c.counts.impl = () =>
        new Promise((resolve) => {
          release = () => resolve([{ n: 2 }]);
        });
      const monitor = new V2NullRowsMonitor(c.prisma, new Logger('V2NullRowsMonitorSpec'));
      monitor.note('memories');
      await flush();
      monitor.note('api_endpoint_embeddings');
      await flush();
      expect(c.countSql).toHaveLength(1);
      release();
      await flush();
      await flush();
      c.counts.impl = async () => [{ n: 3 }];
      monitor.note('api_endpoint_embeddings');
      await flush();
      expect(c.countSql).toHaveLength(2);
    });

    it('buildCountSql interpolates only the table and candidatePredicate(table)', async () => {
      const { buildCountSql, candidatePredicate, BACKFILL_TABLES } = await import(
        '../../../../modules/embeddings/backfill.service.js'
      );
      for (const t of BACKFILL_TABLES) {
        expect(buildCountSql(t)).toBe(
          `SELECT count(*)::int AS n FROM ${t} t WHERE ${candidatePredicate(t)}`,
        );
      }
    });

    it('the search does not wait for the count and never fails because of it', async () => {
      const c = await build('v2');
      let release!: () => void;
      c.counts.impl = () =>
        new Promise((_r, rej) => {
          release = () => rej(new Error('boom row text'));
        });
      const rows = await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`);
      expect(rows).toEqual([]); // returned while the count is still pending
      await flush();
      expect(c.countSql).toHaveLength(1);
      release();
      await flush(); // the rejected count is swallowed: no unhandled rejection
    });

    it('is disabled when the active version is v1', async () => {
      const c = await build('v1');
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(1).join(',')}]`);
      await flush();
      expect(c.countSql).toHaveLength(0);
    });

    it('is logged again once the window elapsed', async () => {
      const c = await build('v2');
      const spy = jest.spyOn(Date, 'now');
      spy.mockReturnValue(1_000_000);
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`);
      await flush();
      spy.mockReturnValue(1_000_000 + 11 * 60 * 1000);
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], `[${vec(2).join(',')}]`);
      await flush();
      expect(c.countSql).toHaveLength(2);
    });
  });

  // keep the enum import used for the composite repository path
  it('composite repository searchSimilar passes the version to the memories table', async () => {
    const c = await build('v2');
    await c.repo.searchSimilar(
      'u1',
      'tenant-1',
      `[${vec(2).join(',')}]`,
      [SearchableTable.MEMORIES],
      5,
    );
    expect(c.searches()).toHaveLength(1);
    for (const call of c.searches()) {
      expect(sqlOf(call).text).toContain('embedding_v2 IS NOT NULL');
    }
    void EmbeddingTaskType;
  });

  describe('A10: v2 never searches invalidated rows (they are not embeddable)', () => {
    it('searchSimilarMemories rejects includeInvalidated=true on v2 and runs no SQL', async () => {
      const c = await build('v2');
      await expect(
        c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], c.service.formatEmbeddingForPg(vec(2)), 10, undefined, true, null, null, 'v2'),
      ).rejects.toThrow(/invalidated/i);
      expect(c.searches()).toHaveLength(0);
    });

    it('searchMemoriesLight rejects includeInvalidated=true on v2 and runs no SQL', async () => {
      const c = await build('v2');
      await expect(
        c.repo.searchMemoriesLight('u1', c.service.formatEmbeddingForPg(vec(2)), 10, undefined, true, [], null, 'tenant-1', [], 'v2'),
      ).rejects.toThrow(/invalidated/i);
      expect(c.searches()).toHaveLength(0);
    });

    it('v1 keeps includeInvalidated=true unchanged', async () => {
      const c = await build('v1');
      await c.repo.searchSimilarMemories('u1', 'tenant-1', ['team-1'], c.service.formatEmbeddingForPg(vec(1)), 10, undefined, true, null, null, 'v1');
      await c.repo.searchMemoriesLight('u1', c.service.formatEmbeddingForPg(vec(1)), 10, undefined, true, [], null, 'tenant-1', [], 'v1');
      expect(c.searches()).toHaveLength(2);
      expect(sqlOf(c.searches()[0]).text).not.toContain('invalidated_at IS NULL');
    });
  });
});
