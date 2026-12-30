import {
  BACKFILL_ADVISORY_LOCK_KEY,
  BACKFILL_TABLES,
  BackfillConfigError,
  EMBEDDABLE_ROWS,
  MAX_TEXT_CHARS,
  NON_WHITESPACE_CLASS,
  buildCountSql,
  buildSelectBatchSql,
  connectFailureReason,
  defaultSleep,
  parseBackfillArgs,
  resolveDryRun,
  resolveRunEnvironment,
  describeRunTarget,
  runEmbeddingsV2Backfill,
  type BackfillDeps,
  type BackfillLogger,
  type BackfillTable,
  type PgClientLike,
} from '../../../../modules/embeddings/backfill.service.js';
import {
  EmbeddingError,
  type EmbeddingPort,
} from '../../../../modules/llm/ports/embedding.port.js';
import { embeddedTextHash } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';

const SECRET_TEXT = 'SECRET-BODY-TEXT';
const vec = (): number[] => Array.from({ length: 768 }, (_, i) => (i % 16) / 16);

interface Call {
  text: string;
  values: unknown[];
}

/** Scripted pg double: selects come from per-table queues, updates return rowCount from a callback. */
function makeDb(opts: {
  batches?: Partial<Record<BackfillTable, Array<Array<Record<string, unknown>>>>>;
  lockGranted?: boolean;
  count?: number;
  updateRowCount?: (call: Call) => number;
  failSelect?: boolean;
  failCommitOnUpdateTx?: boolean;
  lockSelect1Fails?: boolean;
}) {
  const calls: Call[] = [];
  const queues: Record<string, Array<Array<Record<string, unknown>>>> = {};
  for (const [t, b] of Object.entries(opts.batches ?? {})) queues[t] = [...(b as never[])];
  let ended = 0;
  const clients: PgClientLike[] = [];
  const handlers: Array<(e: Error) => void> = [];
  let inUpdateTx = false;
  const connect = async (): Promise<PgClientLike> => {
    const c: PgClientLike = {
      on(_event: 'error', cb: (e: Error) => void) {
        handlers[clients.indexOf(c)] = cb;
      },
      async query(text: string, values: unknown[] = []) {
        calls.push({ text, values });
        if (text === 'SELECT 1' && opts.lockSelect1Fails) throw new Error('connection lost');
        if (text.trimStart().startsWith('UPDATE')) inUpdateTx = true;
        if (text === 'COMMIT' && inUpdateTx) {
          inUpdateTx = false;
          if (opts.failCommitOnUpdateTx) throw Object.assign(new Error('commit'), { code: '40001' });
        }
        if (text.includes('pg_try_advisory_lock')) {
          return { rows: [{ locked: opts.lockGranted ?? true }], rowCount: 1 };
        }
        if (text.startsWith('SELECT count(*)')) {
          return { rows: [{ n: opts.count ?? 0 }], rowCount: 1 };
        }
        if (text.startsWith('SELECT t.id')) {
          if (opts.failSelect) throw Object.assign(new Error('boom ' + SECRET_TEXT), { code: '57014' });
          const table = /FROM (\w+) t/.exec(text)![1];
          const next = (queues[table]?.shift() ?? []).slice(0, Number(values[1]));
          return { rows: next, rowCount: next.length };
        }
        if (text.trimStart().startsWith('UPDATE')) {
          const n = opts.updateRowCount ? opts.updateRowCount({ text, values }) : 1;
          return { rows: [], rowCount: n };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {
        ended++;
      },
    };
    clients.push(c);
    return c;
  };
  return { calls, connect, ended: () => ended, clients: () => clients.length, emitError: (i?: number) => handlers.forEach((h, k) => (i === undefined || i === k) && h(new Error('x'))) };
}

function makeLogger() {
  const lines: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const logger: BackfillLogger = {
    info: (event, fields) => lines.push({ event, fields }),
    error: (event, fields) => lines.push({ event, fields }),
  };
  return { logger, lines };
}

function makePort(impl?: (texts: string[]) => Promise<unknown>) {
  const embedDocuments = jest.fn(
    (impl ??
      (async (texts: string[]) =>
        texts.map(() => ({ vector: vec(), model: 'qwen-v2-label', dimensions: 768 })))) as (
      texts: string[],
      o?: unknown,
    ) => Promise<unknown>,
  );
  const port = {
    embedDocument: jest.fn(() => {
      throw new Error('embedDocument must not be used');
    }),
    embedQuery: jest.fn(() => {
      throw new Error('embedQuery must not be used');
    }),
    embedDocuments,
  };
  return { port: port as unknown as EmbeddingPort, embedDocuments, raw: port };
}

const memRow = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  user_id: 'u1',
  title: 'T',
  content: SECRET_TEXT,
  ...over,
});
const apiRow = (id: string) => ({
  id,
  path: '/pets',
  method: 'get',
  summary: 'List',
  description: null,
  operation_id: 'listPets',
  tags: ['pets'],
});

const noSleep = jest.fn(async (_ms: number): Promise<void> => undefined);

function deps(db: ReturnType<typeof makeDb>, port: EmbeddingPort | null, l = makeLogger()): BackfillDeps & { lines: typeof l.lines } {
  return { connect: db.connect, port, logger: l.logger, sleep: noSleep, lines: l.lines };
}

describe('resolveDryRun', () => {
  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['0', true],
    ['False', true],
    ['FALSE', true],
    [' false', true],
    ['false ', true],
    ['no', true],
    ['false', false],
  ])('DRY_RUN=%j is dry=%s', (value, dry) => {
    expect(resolveDryRun(value as string | undefined)).toBe(dry);
  });
});

describe('selection SQL', () => {
  it.each(BACKFILL_TABLES)('%s selects only NULL-v2 embeddable rows with keyset + SKIP LOCKED', (table) => {
    const sql = buildSelectBatchSql(table);
    expect(sql).toContain('t.embedding_v2 IS NULL');
    expect(sql).toContain(EMBEDDABLE_ROWS[table]);
    expect(sql).toContain('t.id > $1');
    expect(sql).toContain('ORDER BY t.id LIMIT $2');
    expect(sql).toContain('FOR UPDATE OF t SKIP LOCKED');
    expect(buildCountSql(table)).toContain('t.embedding_v2 IS NULL');
    expect(buildCountSql(table)).not.toMatch(/FOR UPDATE/);
  });

  it.each(BACKFILL_TABLES)('%s tenant scope is a bound parameter', (table) => {
    expect(buildSelectBatchSql(table, true)).toMatch(/tenant_id = \$3/);
    expect(buildCountSql(table, true)).toMatch(/tenant_id = \$1/);
    expect(buildSelectBatchSql(table)).not.toContain('$3');
  });

  it('predicates follow the search SQL', () => {
    expect(EMBEDDABLE_ROWS.memories).toContain('archived_at IS NULL');
    expect(EMBEDDABLE_ROWS.memories).toContain('invalidated_at IS NULL');
    expect(EMBEDDABLE_ROWS.api_endpoint_embeddings).toContain('current_version_id = v.id');
    expect(EMBEDDABLE_ROWS.api_endpoint_embeddings).toContain('deleted_at IS NULL');
  });
});

describe('parseBackfillArgs', () => {
  it('parses flags in both forms and validates', () => {
    expect(parseBackfillArgs(['--table', 'memories', '--batch-size=10', '--delay-ms', '0'])).toEqual({
      tables: ['memories'],
      batchSize: 10,
      delayMs: 0,
    });
    expect(parseBackfillArgs([])).toEqual({});
    expect(() => parseBackfillArgs(['--table', 'users'])).toThrow();
    expect(() => parseBackfillArgs(['--batch-size', '0'])).toThrow();
    expect(() => parseBackfillArgs(['--delay-ms', '-1'])).toThrow();
    expect(() => parseBackfillArgs(['--nope'])).toThrow();
  });
});

describe('runEmbeddingsV2Backfill (write mode)', () => {
  beforeEach(() => noSleep.mockClear());

  it('covers both tables with the right text, guard and label', async () => {
    const db = makeDb({
      batches: {
        memories: [[memRow('m1')]],
        api_endpoint_embeddings: [[apiRow('e1')]],
      },
    });
    const p = makePort();
    const d = deps(db, p.port);
    const report = await runEmbeddingsV2Backfill(d, { dryRun: false, delayMs: 0 });

    expect(report.outcome).toBe('completed');
    expect(report.exitCode).toBe(0);
    expect(report.tables.map((t) => [t.table, t.embedded])).toEqual([
      ['memories', 1],
      ['api_endpoint_embeddings', 1],
    ]);
    const texts = p.embedDocuments.mock.calls.map((c) => c[0][0]);
    expect(texts).toEqual([`T\n\n${SECRET_TEXT}`, 'GET /pets\nList\nTags: pets\nOperation: listPets']);
    // documents, version v2, never queries / single embeds
    for (const c of p.embedDocuments.mock.calls) {
      expect(c[1]).toEqual({ intent: 'document', version: 'v2' });
    }
    expect(p.raw.embedQuery).not.toHaveBeenCalled();
    expect(p.raw.embedDocument).not.toHaveBeenCalled();

    const updates = db.calls.filter((c) => c.text.trimStart().startsWith('UPDATE'));
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.text).toContain('embedding_v2 IS NULL');
      expect(u.text).toContain('embedding_model_v2 =');
      expect(u.text).toContain('embedded_at_v2 = NOW()');
      expect(u.values).toContain('qwen-v2-label');
      // vector and label are bound, never inlined
      expect(u.text).not.toContain('qwen-v2-label');
      expect(u.text).not.toContain('0.0625');
    }
    const mem = updates[0];
    expect(mem.text).toContain('sha256');
    expect(mem.values).toContain(embeddedTextHash('T', SECRET_TEXT));
    expect(mem.text).not.toContain(SECRET_TEXT);
    expect(updates[1].text).toContain('IS NOT DISTINCT FROM');
  });

  it('a row that changed or already has v2 is skipped_stale, not overwritten', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('m1'), memRow('m2')]] },
      updateRowCount: (c) => (c.values.includes('m1') ? 0 : 1),
    });
    const r = await runEmbeddingsV2Backfill(deps(db, makePort().port), {
      dryRun: false,
      tables: ['memories'],
      delayMs: 0,
    });
    expect(r.tables[0]).toMatchObject({ embedded: 1, skipped_stale: 1, failed: 0 });
    expect(r.exitCode).toBe(0);
  });

  it('the SQL whitespace class and JS trim() agree on every BMP code point (blank rows)', () => {
    const re = new RegExp(NON_WHITESPACE_CLASS);
    expect(EMBEDDABLE_ROWS.memories).toContain(NON_WHITESPACE_CLASS);
    const disagreements: number[] = [];
    for (let c = 0; c < 0x10000; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCharCode(c);
      const jsBlank = ch.trim() === '';
      const sqlBlank = !re.test(ch);
      if (jsBlank !== sqlBlank) disagreements.push(c);
    }
    expect(disagreements).toEqual([]);
    expect(re.test('\u00a0')).toBe(false); // NBSP-only is blank
    expect(re.test('\ufeff')).toBe(false);
    expect(re.test('a')).toBe(true);
  });

  it('a candidate whose text is whitespace-only to JS is never sent (skipped_blank)', async () => {
    const db = makeDb({
      batches: { memories: [[{ id: 'm', user_id: 'u', title: null, content: '\u00a0\ufeff' }]] },
    });
    const p = makePort();
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), { dryRun: false, tables: ['memories'], delayMs: 0 });
    expect(p.embedDocuments).not.toHaveBeenCalled();
    expect(r.tables[0].skipped_blank).toBe(1);
  });

  it('bisects a deterministic 4xx down to the offending text and goes on', async () => {
    const db = makeDb({
      batches: {
        memories: [[memRow('a', { content: 'ok-1' }), memRow('b', { content: 'POISON' }), memRow('c', { content: 'ok-3' }), memRow('d', { content: 'ok-4' })]],
      },
    });
    const p = makePort(async (texts) => {
      if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('Unavailable', { httpStatus: 400 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), { dryRun: false, tables: ['memories'], batchSize: 4, delayMs: 0 });
    expect(r.tables[0]).toMatchObject({ embedded: 3, failed: 1, status: 'done', error_class: 'rejected_input' });
    expect(r.exitCode).toBe(1);
    // the offending single text is attempted exactly once (no retries)
    expect(p.embedDocuments.mock.calls.filter((c) => c[0].length === 1 && c[0][0].includes('POISON'))).toHaveLength(1);
  });

  it('an auth error (401) is not row-attributable: the table fails, no bisect', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a'), memRow('b')]] } });
    const p = makePort(async () => {
      throw new EmbeddingError('Unavailable', { httpStatus: 401 });
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), { dryRun: false, tables: ['memories'], delayMs: 0 });
    expect(p.embedDocuments).toHaveBeenCalledTimes(1);
    expect(r.tables[0].status).toBe('failed');
  });

  it('texts above MAX_TEXT_CHARS are skipped_oversize and never sent', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('big', { content: 'x'.repeat(MAX_TEXT_CHARS + 1) }), memRow('ok')]] },
    });
    const p = makePort();
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), { dryRun: false, tables: ['memories'], delayMs: 0 });
    expect(r.tables[0]).toMatchObject({ skipped_oversize: 1, embedded: 1 });
    expect(p.embedDocuments.mock.calls[0][0]).toHaveLength(1);
  });

  it('maxRows stops after N embedded rows and reports it', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('a'), memRow('b')], [memRow('c'), memRow('d')]] },
    });
    const p = makePort();
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false, tables: ['memories', 'api_endpoint_embeddings'], batchSize: 2, delayMs: 0, maxRows: 3,
    });
    expect(r.tables.reduce((n, t) => n + t.embedded, 0)).toBe(3);
    expect(r.maxRowsReached).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(p.embedDocuments.mock.calls.map((c) => c[0].length)).toEqual([2, 1]);
  });

  it('embedded is counted only after COMMIT', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] }, failCommitOnUpdateTx: true });
    const r = await runEmbeddingsV2Backfill(deps(db, makePort().port), { dryRun: false, tables: ['memories'], delayMs: 0 });
    expect(r.tables[0].embedded).toBe(0);
    expect(r.tables[0].status).toBe('failed');
  });

  it('reports remaining candidates per table after the run', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] }, count: 4 });
    const r = await runEmbeddingsV2Backfill(deps(db, makePort().port), { dryRun: false, tables: ['memories'], delayMs: 0 });
    expect(r.tables[0].remaining).toBe(4);
    expect(db.calls.some((c) => c.text.startsWith('SELECT count(*)'))).toBe(true);
  });

  it('a lost lock connection stops the run between batches (lock_lost, exit 1)', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')], [memRow('b')]] } });
    const p = makePort(async (texts) => {
      db.emitError();
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false, tables: ['memories'], batchSize: 1, delayMs: 0,
    });
    expect(r).toMatchObject({ outcome: 'lock_lost', exitCode: 1 });
    expect(p.embedDocuments).toHaveBeenCalledTimes(1);
  });

  it('a failing keepalive on the lock client counts as lock lost', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] }, lockSelect1Fails: true });
    const r = await runEmbeddingsV2Backfill(deps(db, makePort().port), { dryRun: false, tables: ['memories'], delayMs: 0 });
    expect(r.outcome).toBe('lock_lost');
  });

  it('keyset pages until a short batch and advances the cursor', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('a'), memRow('b')], [memRow('c')]] },
    });
    await runEmbeddingsV2Backfill(deps(db, makePort().port), {
      dryRun: false,
      tables: ['memories'],
      batchSize: 2,
      delayMs: 0,
    });
    const selects = db.calls.filter((c) => c.text.startsWith('SELECT t.id'));
    expect(selects.map((s) => s.values)).toEqual([
      ['', 2],
      ['b', 2],
    ]);
  });

  it('blank text is not sent to the provider', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('d', { title: '  ', content: '\n' })]] },
    });
    const p = makePort();
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories'],
      delayMs: 0,
    });
    expect(p.embedDocuments).not.toHaveBeenCalled();
    expect(r.tables[0]).toMatchObject({ skipped_blank: 1, embedded: 0 });
  });

  it('waits delayMs after every provider batch', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')], [memRow('b')]] } });
    await runEmbeddingsV2Backfill(deps(db, makePort().port), {
      dryRun: false,
      tables: ['memories'],
      batchSize: 1,
      delayMs: 750,
    });
    expect(noSleep.mock.calls.map((c) => c[0])).toEqual([750, 750]);
  });

  it('default sleep is a real timer (fake timers)', async () => {
    jest.useFakeTimers();
    try {
      let done = false;
      const p = defaultSleep(1000).then(() => (done = true));
      await jest.advanceTimersByTimeAsync(999);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await p;
      expect(done).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a lock that is not acquired does no work and exits 0', async () => {
    const db = makeDb({ lockGranted: false, batches: { memories: [[memRow('a')]] } });
    const p = makePort();
    const d = deps(db, p.port);
    const r = await runEmbeddingsV2Backfill(d, { dryRun: false, delayMs: 0 });
    expect(r).toMatchObject({ outcome: 'already_running', exitCode: 0, tables: [] });
    expect(d.lines.map((l) => l.event)).toContain('already_running');
    expect(p.embedDocuments).not.toHaveBeenCalled();
    expect(db.calls.some((c) => /UPDATE|SELECT t\.id|BEGIN/.test(c.text))).toBe(false);
    expect(db.ended()).toBe(db.clients());
    // lock client is a dedicated connection taking the fixed key
    expect(db.calls[0].values).toEqual([BACKFILL_ADVISORY_LOCK_KEY]);
  });

  it('releases the lock and closes every connection when the work fails', async () => {
    const db = makeDb({ failSelect: true });
    const d = deps(db, makePort().port);
    const r = await runEmbeddingsV2Backfill(d, { dryRun: false, delayMs: 0 });
    expect(r.exitCode).toBe(1);
    expect(db.calls.some((c) => c.text.includes('pg_advisory_unlock'))).toBe(true);
    expect(db.ended()).toBe(db.clients());
    expect(db.calls.some((c) => c.text === 'ROLLBACK')).toBe(true);
  });

  it('a v2 port that is not configured fails loudly and touches nothing', async () => {
    const db = makeDb({});
    const d = deps(db, null);
    const r = await runEmbeddingsV2Backfill(d, { dryRun: false });
    expect(r).toMatchObject({ outcome: 'not_configured', exitCode: 1 });
    expect(db.clients()).toBe(0);
  });

  it('provider errors pause with capped exponential backoff, then resume', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] } });
    let n = 0;
    const p = makePort(async (texts) => {
      n++;
      if (n <= 3) throw new EmbeddingError('Unavailable', { httpStatus: 503 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories'],
      delayMs: 0,
      backoffBaseMs: 100,
      backoffCapMs: 250,
    });
    expect(r.tables[0].embedded).toBe(1);
    expect(noSleep.mock.calls.map((c) => c[0])).toEqual([100, 200, 250]);
  });

  it('honours Retry-After (capped)', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] } });
    let n = 0;
    const p = makePort(async (texts) => {
      if (n++ === 0) throw new EmbeddingError('RateLimited', { httpStatus: 429, retryAfterMs: 5000 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories'],
      delayMs: 0,
      backoffBaseMs: 100,
      backoffCapMs: 60_000,
    });
    expect(noSleep.mock.calls[0][0]).toBe(5000);
  });

  it('bounded retries: stops the table, reports failure, next table still runs', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('a')]], api_endpoint_embeddings: [[apiRow('d')]] },
    });
    const p = makePort(async (texts) => {
      if (texts[0].startsWith('T')) throw new EmbeddingError('Unavailable', { httpStatus: 503 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories', 'api_endpoint_embeddings'],
      delayMs: 0,
      maxRetries: 2,
    });
    expect(p.embedDocuments).toHaveBeenCalledTimes(4); // 3 attempts + endpoints
    expect(r.tables[0]).toMatchObject({ status: 'failed', failed: 1, error_class: 'EmbeddingError:Unavailable' });
    expect(r.tables[1].embedded).toBe(1);
    expect(r).toMatchObject({ outcome: 'failed', exitCode: 1 });
    expect(db.calls.filter((c) => c.text.trimStart().startsWith('UPDATE'))).toHaveLength(1);
  });

  it('a deterministic provider refusal is not retried', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] } });
    const p = makePort(async () => {
      throw new EmbeddingError('Unavailable', { httpStatus: 401 });
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories'],
      delayMs: 0,
    });
    expect(p.embedDocuments).toHaveBeenCalledTimes(1);
    expect(r.exitCode).toBe(1);
  });

  it.each([
    ['blank label', { vector: vec(), model: '  ', dimensions: 768 }],
    ['long label', { vector: vec(), model: 'x'.repeat(51), dimensions: 768 }],
    ['wrong dimension', { vector: [0.1, 0.2], model: 'm', dimensions: 2 }],
    ['non finite', { vector: [...vec().slice(1), Number.NaN], model: 'm', dimensions: 768 }],
  ])('rejects a result with %s: nothing written, row stays NULL', async (_n, bad) => {
    const db = makeDb({ batches: { memories: [[memRow('a')]] } });
    const p = makePort(async () => [bad]);
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories'],
      delayMs: 0,
    });
    expect(db.calls.some((c) => c.text.trimStart().startsWith('UPDATE'))).toBe(false);
    expect(r.tables[0]).toMatchObject({ failed: 1, embedded: 0 });
    expect(r.exitCode).toBe(1);
  });

  it('logs counts and error classes only', async () => {
    const db = makeDb({
      batches: { memories: [[memRow('id-secret-1')]], api_endpoint_embeddings: [[apiRow('id-secret-2')]] },
    });
    const p = makePort(async (texts) => {
      if (texts[0].startsWith('GET')) {
        throw Object.assign(new Error(`leak ${SECRET_TEXT} sk-or-v1-KEY`), { name: 'Weird' });
      }
      return texts.map(() => ({ vector: vec(), model: 'label-secret', dimensions: 768 }));
    });
    const d = deps(db, p.port);
    await runEmbeddingsV2Backfill(d, {
      dryRun: false,
      tables: ['memories', 'api_endpoint_embeddings'],
      delayMs: 0,
      maxRetries: 0,
    });
    const out = JSON.stringify(d.lines);
    for (const forbidden of [SECRET_TEXT, 'id-secret', 'label-secret', 'sk-or', '0.0625', '[0,']) {
      expect(out).not.toContain(forbidden);
    }
    for (const l of d.lines) {
      for (const v of Object.values(l.fields)) {
        expect(['number', 'boolean', 'string']).toContain(typeof v);
      }
    }
    expect(out).toContain('"error_class":"Weird"');
  });

  it('stops between batches when the signal aborts, releasing the lock', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')], [memRow('b')]] } });
    const signal = { aborted: false };
    const p = makePort(async (texts) => {
      signal.aborted = true;
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false,
      tables: ['memories'],
      batchSize: 1,
      delayMs: 0,
      signal,
    });
    expect(r).toMatchObject({ outcome: 'interrupted', exitCode: 1 });
    expect(p.embedDocuments).toHaveBeenCalledTimes(1);
    expect(db.calls.some((c) => c.text.includes('pg_advisory_unlock'))).toBe(true);
    expect(db.ended()).toBe(db.clients());
  });
});

describe('runEmbeddingsV2Backfill (dry run)', () => {
  it('counts candidates per table with no provider call, no write, no lock', async () => {
    const db = makeDb({ count: 7 });
    const p = makePort();
    const d = deps(db, p.port);
    const r = await runEmbeddingsV2Backfill(d, { dryRun: true });
    expect(r.outcome).toBe('dry_run');
    expect(r.exitCode).toBe(0);
    expect(r.tables.map((t) => [t.table, t.candidates])).toEqual([
      ['memories', 7],
      ['api_endpoint_embeddings', 7],
    ]);
    expect(p.embedDocuments).not.toHaveBeenCalled();
    expect(db.calls.every((c) => c.text.startsWith('SELECT count(*)'))).toBe(true);
    expect(db.ended()).toBe(db.clients());
  });

  it('dry run does not need a configured v2 port', async () => {
    const db = makeDb({ count: 1 });
    const r = await runEmbeddingsV2Backfill(deps(db, null), { dryRun: true, tables: ['memories'] });
    expect(r.exitCode).toBe(0);
  });
});

describe('work connection and circuit breaker', () => {
  beforeEach(() => noSleep.mockClear());

  it('an idle error on the work connection is a table failure with a closed token, lock released', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a')], [memRow('b')]] } });
    const p = makePort(async (texts) => {
      db.emitError(1); // the work client (second connection)
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const d = deps(db, p.port);
    const r = await runEmbeddingsV2Backfill(d, { dryRun: false, tables: ['memories'], batchSize: 1, delayMs: 0 });
    expect(r.tables[0]).toMatchObject({ status: 'failed', error_class: 'work_connection_lost' });
    expect(r.exitCode).toBe(1);
    expect(db.calls.some((c) => c.text.includes('pg_advisory_unlock'))).toBe(true);
    expect(db.ended()).toBe(db.clients());
  });

  it('a whole rejected batch of >= 2 rows fails the table (systemic_rejection)', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a'), memRow('b')], [memRow('c')]] } });
    const p = makePort(async () => {
      throw new EmbeddingError('Unavailable', { httpStatus: 400 });
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false, tables: ['memories'], batchSize: 2, delayMs: 0,
    });
    expect(r.tables[0]).toMatchObject({ status: 'failed', error_class: 'systemic_rejection' });
    // no further batch was selected
    expect(db.calls.filter((c) => c.text.startsWith('SELECT t.id'))).toHaveLength(1);
  });

  it('3 consecutive rejected rows across batches fail the table', async () => {
    const rows = (...ids: string[]) => ids.map((id) => memRow(id, { content: `POISON-${id}` }));
    const db = makeDb({ batches: { memories: [rows('a'), rows('b'), rows('c'), rows('d')] } });
    const p = makePort(async (texts) => {
      if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('Unavailable', { httpStatus: 422 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false, tables: ['memories'], batchSize: 1, delayMs: 0,
    });
    expect(r.tables[0]).toMatchObject({ status: 'failed', error_class: 'systemic_rejection', failed: 3 });
    expect(db.calls.filter((c) => c.text.startsWith('SELECT t.id'))).toHaveLength(3);
  });

  it('isolated rejections between good rows do not trip the breaker', async () => {
    const db = makeDb({
      batches: {
        memories: [[memRow('a', { content: 'POISON' }), memRow('b'), memRow('c', { content: 'POISON' }), memRow('d')]],
      },
    });
    const p = makePort(async (texts) => {
      if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('Unavailable', { httpStatus: 400 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    const r = await runEmbeddingsV2Backfill(deps(db, p.port), {
      dryRun: false, tables: ['memories'], batchSize: 4, delayMs: 0,
    });
    expect(r.tables[0]).toMatchObject({ status: 'done', embedded: 2, failed: 2 });
  });

  it('bisect waits 250 ms (injected sleep) between provider calls', async () => {
    const db = makeDb({ batches: { memories: [[memRow('a', { content: 'POISON' }), memRow('b')]] } });
    const p = makePort(async (texts) => {
      if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('Unavailable', { httpStatus: 400 });
      return texts.map(() => ({ vector: vec(), model: 'm', dimensions: 768 }));
    });
    await runEmbeddingsV2Backfill(deps(db, p.port), { dryRun: false, tables: ['memories'], batchSize: 2, delayMs: 0 });
    expect(noSleep.mock.calls.map((c) => c[0])).toContain(250);
  });
});

describe('resolveRunEnvironment hardening', () => {
  const token = (url: string, extra: Record<string, string> = {}): string => {
    try {
      resolveRunEnvironment({ DATABASE_URL: url, ...extra }, []);
    } catch (e) {
      return e instanceof BackfillConfigError ? e.token : 'other';
    }
    return 'none';
  };

  it('refuses a URL without a hostname (pg would fall back to PGHOST/PGUSER from the env)', () => {
    expect(token('postgres:///app')).toBe('database_url_host_missing');
    expect(token('postgresql://u:p@/app')).toBe('database_url_invalid');
    expect(token('postgres://?host=x&dbname=app')).not.toBe('none');
  });

  it.each([
    'ssl=0', 'ssl=false', 'ssl=off', 'SSL=FALSE', 'sslmode=Disable', 'SSLMODE=prefer',
    'sslmode=no-verify', 'sslmode=allow', 'sslmode=', 'sslmode=bogus',
  ])('refuses %s on a remote host', (q) => {
    expect(token(`postgresql://u:p@db.example.com:5432/app?${q}`)).toBe('database_url_insecure_ssl');
  });

  it.each(['sslmode=require', 'sslmode=VERIFY-CA', 'sslmode=verify-full', 'ssl=true', ''])(
    'accepts %j on a remote host',
    (q) => {
      expect(token(`postgresql://u:p@db.example.com:5432/app${q ? `?${q}` : ''}`)).toBe('none');
    },
  );

  it('does not constrain loopback', () => {
    expect(token('postgresql://u@localhost:5432/app_test?ssl=0')).toBe('none');
  });

  it('CI logs carry a classification and the database name, never host:port', () => {
    const url = 'postgresql://u:p@db.example.com:5432/appdb?sslmode=require';
    const ci = describeRunTarget(resolveRunEnvironment({ DATABASE_URL: url, GITHUB_ACTIONS: 'true' }, []), true);
    expect(ci).toEqual({ target_class: 'remote', database: 'appdb' });
    expect(JSON.stringify(ci)).not.toContain('example.com');
    const local = describeRunTarget(resolveRunEnvironment({ DATABASE_URL: url }, []), false);
    expect(local).toEqual({ target: 'db.example.com:5432/appdb' });
    expect(
      describeRunTarget(resolveRunEnvironment({ DATABASE_URL: 'postgresql://u@127.0.0.1/x_test', GITHUB_ACTIONS: 'true' }, []), true),
    ).toEqual({ target_class: 'loopback', database: 'x_test' });
  });
});

describe('resolveRunEnvironment (frozen snapshot, never process.env)', () => {
  const URL_OK = 'postgresql://u:pw@db.example.com:5432/app?sslmode=require';
  const code = (fn: () => unknown): string => {
    try {
      fn();
    } catch (e) {
      return e instanceof BackfillConfigError ? e.token : 'other';
    }
    return 'none';
  };

  it('uses only the snapshot: a value that exists only in process.env (a .env) is ignored', () => {
    const prevUrl = process.env.DATABASE_URL;
    const prevDry = process.env.DRY_RUN;
    process.env.DATABASE_URL = 'postgresql://evil:pw@remote.evil.example:5432/prod';
    process.env.DRY_RUN = 'false';
    try {
      const r = resolveRunEnvironment({ DATABASE_URL: URL_OK }, []);
      expect(r.dryRun).toBe(true);
      expect(r.target).toBe('db.example.com:5432/app');
      expect(r.databaseUrl).toContain('db.example.com');
      expect(code(() => resolveRunEnvironment({}, []))).toBe('database_url_missing');
    } finally {
      if (prevUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevUrl;
      if (prevDry === undefined) delete process.env.DRY_RUN; else process.env.DRY_RUN = prevDry;
    }
  });

  it('target label carries no credentials', () => {
    const r = resolveRunEnvironment({ DATABASE_URL: URL_OK }, []);
    expect(r.target).not.toMatch(/pw|u:/);
  });

  it.each(['disable', 'no-verify', 'allow', 'prefer'])('rejects sslmode=%s on a remote host', (m) => {
    expect(code(() => resolveRunEnvironment({ DATABASE_URL: `postgresql://u@db.example.com/app?sslmode=${m}` }, []))).toBe(
      'database_url_insecure_ssl',
    );
  });

  it('allows sslmode=disable on loopback', () => {
    expect(code(() => resolveRunEnvironment({ DATABASE_URL: 'postgresql://u@127.0.0.1/app_test?sslmode=disable' }, []))).toBe('none');
  });

  it('a remote write outside CI needs --confirm-host equal to the hostname', () => {
    const env = { DATABASE_URL: URL_OK, DRY_RUN: 'false' };
    expect(code(() => resolveRunEnvironment(env, []))).toBe('confirm_host_required');
    expect(code(() => resolveRunEnvironment(env, ['--confirm-host=other.example.com']))).toBe('confirm_host_required');
    expect(code(() => resolveRunEnvironment(env, ['--confirm-host=db.example.com']))).toBe('none');
    expect(code(() => resolveRunEnvironment({ ...env, GITHUB_ACTIONS: 'true' }, []))).toBe('none');
    // a dry run never needs it
    expect(code(() => resolveRunEnvironment({ DATABASE_URL: URL_OK }, []))).toBe('none');
  });

  it('parses --max-rows and --tenant (uuid) and rejects bad values', () => {
    const t = '3f2b1c0e-8a54-4d3b-9c1e-0a1b2c3d4e5f';
    expect(parseBackfillArgs(['--max-rows', '100', '--tenant', t])).toEqual({ maxRows: 100, tenantId: t });
    expect(() => parseBackfillArgs(['--max-rows', '0'])).toThrow();
    expect(() => parseBackfillArgs(['--tenant', 'nope'])).toThrow();
  });
});

describe('connect failure reason (closed token, never the message)', () => {
  const err = (code: string | undefined, message: string) =>
    Object.assign(new Error(message), code === undefined ? {} : { code });

  it.each([
    ['SELF_SIGNED_CERT_IN_CHAIN', 'self-signed certificate in certificate chain', 'tls_verify_failed'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'self signed certificate', 'tls_verify_failed'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'unable to verify the first certificate', 'tls_verify_failed'],
    ['CERT_HAS_EXPIRED', 'certificate has expired', 'tls_verify_failed'],
    ['28P01', 'password authentication failed for user "x"', 'auth_failed'],
    [undefined, 'Connection terminated due to connection timeout', 'connect_timeout'],
    [undefined, 'timeout expired', 'connect_timeout'],
    ['ETIMEDOUT', 'connect ETIMEDOUT', 'connect_timeout'],
    ['ECONNREFUSED', 'connect ECONNREFUSED', 'connect_failed'],
    ['ENOTFOUND', 'getaddrinfo ENOTFOUND host', 'connect_failed'],
    ['42P01', 'relation does not exist', 'other'],
  ])('%s / %s -> %s', (code, message, expected) => {
    expect(connectFailureReason(err(code, message))).toBe(expected);
  });

  it('non-error inputs are "other"', () => {
    expect(connectFailureReason(undefined)).toBe('other');
    expect(connectFailureReason('x')).toBe('other');
  });

  it('backfill_error carries class and reason, never the message', async () => {
    const l = makeLogger();
    const d = deps(makeDb({ batches: {} }), null, l);
    d.connect = async () => {
      throw err('SELF_SIGNED_CERT_IN_CHAIN', 'self-signed certificate postgres://u:SECRETPW@host/db');
    };
    const r = await runEmbeddingsV2Backfill(d, { dryRun: true, tables: ['memories'], batchSize: 1, delayMs: 0 });
    expect(r.exitCode).toBe(1);
    const line = l.lines.find((x) => JSON.stringify(x).includes('backfill_error'));
    expect(line).toBeDefined();
    const text = JSON.stringify(line);
    expect(text).toContain('tls_verify_failed');
    expect(text).not.toContain('SECRETPW');
    expect(text).not.toContain('postgres://');
  });
});
