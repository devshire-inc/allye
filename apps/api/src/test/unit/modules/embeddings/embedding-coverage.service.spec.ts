import { Prisma } from '@prisma/client';
import {
  EmbeddingCoverageService,
  LoggingEmbeddingCoverageAlerts,
  PrismaCoverageDb,
  coverageCountSql,
  getCoverage,
  type EmbeddingCoverageEvent,
} from '../../../../modules/embeddings/embedding-coverage.service';
import {
  BACKFILL_TABLES,
  EMBEDDABLE_ROWS,
  buildCountSql,
  candidatePredicate,
} from '../../../../modules/embeddings/backfill.service';

type Q = { text: string };

function fakePgClient(counts: Record<string, { total: number; missing: number }>, opts: { failOn?: RegExp } = {}) {
  const log: string[] = [];
  const client = {
    query: jest.fn(async (text: string) => {
      log.push(text);
      if (opts.failOn?.test(text)) throw Object.assign(new Error('secret-host.example boom'), { name: 'PgError', code: '57014' });
      for (const t of BACKFILL_TABLES) {
        if (text === coverageCountSql(t, 'total')) return { rows: [{ n: counts[t].total }] };
        if (text === coverageCountSql(t, 'missing')) return { rows: [{ n: counts[t].missing }] };
      }
      return { rows: [] };
    }),
    end: jest.fn(),
  };
  return { client, log };
}

describe('coverageCountSql / getCoverage (ALY-38.11)', () => {
  it('uses the shared predicates, no new predicate text', () => {
    for (const t of BACKFILL_TABLES) {
      expect(coverageCountSql(t, 'missing')).toBe(buildCountSql(t));
      expect(coverageCountSql(t, 'missing')).toContain(candidatePredicate(t));
      expect(coverageCountSql(t, 'total')).toBe(
        `SELECT count(*)::int AS n FROM ${t} t WHERE ${EMBEDDABLE_ROWS[t]}`,
      );
      expect(coverageCountSql(t, 'total')).not.toContain('embedding_v2');
    }
  });

  it('reads per table totals and missing inside a read-only transaction with a LOCAL timeout', async () => {
    const { client, log } = fakePgClient({
      memories: { total: 10, missing: 2 },
      api_endpoint_embeddings: { total: 4, missing: 4 },
    });
    const report = await getCoverage(client as never);
    expect(report).toEqual({
      memories: { total: 10, missingV2: 2 },
      api_endpoint_embeddings: { total: 4, missingV2: 4 },
    });
    expect(log[0]).toMatch(/^BEGIN .*READ ONLY/);
    expect(log[1]).toMatch(/^SET LOCAL statement_timeout = \d+$/);
    expect(log[log.length - 1]).toBe('COMMIT');
    expect(log).toHaveLength(2 + 4 + 1);
  });

  it('rolls back and rethrows on a query failure', async () => {
    const { client, log } = fakePgClient({} as never, { failOn: /count\(\*\)/ });
    await expect(getCoverage(client as never)).rejects.toThrow();
    expect(log[log.length - 1]).toBe('ROLLBACK');
  });
});

function fakePrisma(counts: Record<string, { total: number; missing: number }>, behavior: 'ok' | 'fail' | 'hang' = 'ok') {
  const statements: string[] = [];
  const options: unknown[] = [];
  const tx = {
    $executeRaw: jest.fn(async (q: Prisma.Sql) => {
      statements.push(q.sql);
    }),
    $queryRaw: jest.fn(async (q: Prisma.Sql) => {
      statements.push(q.sql);
      if (behavior === 'fail') throw Object.assign(new Error('postgres://u:p@host/db'), { name: 'PrismaClientKnownRequestError' });
      for (const t of BACKFILL_TABLES) {
        if (q.sql === coverageCountSql(t, 'total')) return [{ n: counts[t].total }];
        if (q.sql === coverageCountSql(t, 'missing')) return [{ n: counts[t].missing }];
      }
      return [{ n: NaN }];
    }),
  };
  const prisma = {
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>, o?: unknown) => {
      options.push(o);
      if (behavior === 'hang') return new Promise(() => undefined);
      return fn(tx);
    }),
  };
  return { prisma, tx, statements, options };
}

const FULL = {
  memories: { total: 10, missing: 0 },
  api_endpoint_embeddings: { total: 0, missing: 0 },
};

function build(version: 'v1' | 'v2', prismaLike: unknown, intervalMs?: number) {
  const events: EmbeddingCoverageEvent[] = [];
  const svc = new EmbeddingCoverageService(
    { activeVersion: version } as never,
    prismaLike as never,
    { record: (e) => events.push(e) },
    intervalMs,
  );
  return { svc, events };
}

describe('interactive transaction timeout above the statement timeout', () => {
  it('PrismaCoverageDb passes an explicit timeout of 15000 ms with the isolation level', async () => {
    const f = fakePrisma(FULL);
    const db = new PrismaCoverageDb(f.prisma as never);
    await db.readTransaction(async () => undefined);
    expect(f.options[0]).toEqual(expect.objectContaining({ timeout: 15000 }));
    expect(f.options[0]).toEqual(expect.objectContaining({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
  });
});

describe('EmbeddingCoverageService boot gauge (ALY-38.11, AC-08, AC-09, D-53)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('does nothing and keeps no timer when v1 is active', async () => {
    const f = fakePrisma(FULL);
    const { svc, events } = build('v1', f.prisma);
    await svc.onApplicationBootstrap();
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
    svc.onModuleDestroy();
  });

  it('emits one info event per table at full coverage when v2 is active', async () => {
    const f = fakePrisma(FULL);
    const { svc, events } = build('v2', f.prisma);
    svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      { table: 'memories', version: 'v2', total: 10, missing: 0, ratio: 1, level: 'info' },
      { table: 'api_endpoint_embeddings', version: 'v2', total: 0, missing: 0, ratio: 1, level: 'info' },
    ]);
    svc.onModuleDestroy();
  });

  it('raises warn below 100 percent and uses a read-only, LOCAL-timeout transaction', async () => {
    const f = fakePrisma({ ...FULL, memories: { total: 8, missing: 2 } });
    const { svc, events } = build('v2', f.prisma);
    svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(events[0]).toEqual({ table: 'memories', version: 'v2', total: 8, missing: 2, ratio: 0.75, level: 'warn' });
    expect(events.slice(1).every((e) => e.level === 'info')).toBe(true);
    expect(f.statements[0]).toBe('SET TRANSACTION READ ONLY');
    expect(f.statements[1]).toMatch(/^SET LOCAL statement_timeout = \d+$/);
    svc.onModuleDestroy();
  });

  it('re-emits periodically while v2 is active and clears the interval on destroy', async () => {
    const f = fakePrisma({ ...FULL, memories: { total: 8, missing: 1 } });
    const { svc, events } = build('v2', f.prisma, 60_000);
    svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(events).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(4);
    expect(jest.getTimerCount()).toBe(1);
    svc.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(events).toHaveLength(4);
  });

  it('unrefs the interval so it never keeps the process alive', () => {
    const f = fakePrisma(FULL);
    const spy = jest.spyOn(global, 'setInterval');
    const { svc } = build('v2', f.prisma);
    svc.onApplicationBootstrap();
    const timer = spy.mock.results[0].value as { hasRef?: () => boolean };
    if (typeof timer?.hasRef === 'function') expect(timer.hasRef()).toBe(false);
    svc.onModuleDestroy();
    spy.mockRestore();
  });

  it('never throws on a DB error and logs only an error class', async () => {
    const f = fakePrisma(FULL, 'fail');
    const { svc, events } = build('v2', f.prisma);
    const warn = jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    expect(() => svc.onApplicationBootstrap()).not.toThrow();
    await jest.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toBe('embedding.coverage_unavailable error_class=PrismaClientKnownRequestError');
    expect(line).not.toMatch(/postgres|@|host/);
    svc.onModuleDestroy();
  });

  it('does not await the gauge: bootstrap returns at once even if the query hangs', async () => {
    const f = fakePrisma(FULL, 'hang');
    const { svc } = build('v2', f.prisma);
    const out = svc.onApplicationBootstrap();
    // synchronous: the hook returned before the (never resolving) transaction settled
    expect(out).toBeUndefined();
    await expect(Promise.resolve(out)).resolves.toBeUndefined();
    expect(f.prisma.$transaction).toHaveBeenCalledTimes(1);
    // a hung measurement is not piled up by the interval
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000 * 3);
    expect(f.prisma.$transaction).toHaveBeenCalledTimes(1);
    svc.onModuleDestroy();
  });

  it('treats an invalid count as unavailable instead of emitting it', async () => {
    const f = fakePrisma({ ...FULL, memories: { total: NaN, missing: 0 } });
    const { svc, events } = build('v2', f.prisma);
    svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(0);
    expect(events.map((e) => e.table)).toEqual(['api_endpoint_embeddings']);
    svc.onModuleDestroy();
  });

  it('the default sink logs counts only, warn when missing', () => {
    const sink = new LoggingEmbeddingCoverageAlerts();
    const logger = (sink as unknown as { logger: { warn: jest.Mock; log: jest.Mock } }).logger;
    logger.warn = jest.fn();
    logger.log = jest.fn();
    sink.record({ table: 'memories', version: 'v2', total: 4, missing: 1, ratio: 0.75, level: 'warn' });
    sink.record({ table: 'memories', version: 'v2', total: 4, missing: 0, ratio: 1, level: 'info' });
    expect(logger.warn).toHaveBeenCalledWith('embedding.coverage table=memories version=v2 total=4 missing=1 ratio=0.75 level=warn');
    expect(logger.log).toHaveBeenCalledWith('embedding.coverage table=memories version=v2 total=4 missing=0 ratio=1 level=info');
  });
});

describe('module wiring', () => {
  it('registers the coverage service in EmbeddingsModule', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../modules/embeddings/embeddings.module.ts'),
      'utf8',
    );
    expect(src).toContain('EmbeddingCoverageService');
  });
});
