import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { EmbeddingPort } from '../../../../modules/llm/ports/embedding.port.js';
import {
  runEmbeddingsV2Backfill,
  type BackfillDeps,
  type PgClientLike,
} from '../../../../modules/embeddings/backfill.service.js';
import {
  MemoryDbContext,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  memoryTestDatabaseUrl,
  seedMemoryTenant,
} from '../memories-realdb/harness.js';
import { recordMetric, timeMsAsync } from '../../../test-metrics.js';

/**
 * ALY-38.4 (AC-04, AC-05, BR-04): the v2 backfill against a real Postgres + pgvector.
 * CI-ONLY: skipped without OAUTH_DATABASE_URL (like the memories-realdb siblings); the unit
 * suite proves the SQL text, this suite proves behavior:
 *   1. both tables (memories, api_endpoint_embeddings) are filled with the fake provider's label; archived/invalidated/
 *      deleted-spec/old-version rows and v1 columns are untouched;
 *   2. a rerun is a no-op (no provider call);
 *   3. two concurrent runs write each row exactly once (advisory lock + NULL guard);
 *   4. a concurrent text edit during the provider call wins: the stale vector is dropped
 *      (skipped_stale) and the next run embeds the new text;
 *   5. a v2 written meanwhile (dual write) is not overwritten (memories);
 *   6. a row locked FOR UPDATE by another connection is skipped without waiting, stays NULL,
 *      and is filled by the next run;
 *   7. endpoint column drift and a title-only memory edit during the call are stale;
 *   8. blank (incl. NBSP-only) memories are not candidates; team-scope memories are.
 * Every run is scoped to this context's tenant so parallel suites are never touched. The
 * provider is a deterministic fake; no network.
 */
describeMemoryDb('embeddings v2 backfill (real DB)', () => {
  jest.setTimeout(120_000);

  let ctx: MemoryDbContext;
  let userId: string;
  let teamId: string;
  let specId: string;
  let versionId: string;
  let oldVersionId: string;
  let deletedSpecId: string;
  let deletedVersionId: string;
  const url = memoryTestDatabaseUrl() as string;
  const vec = (seed: number): number[] => Array.from({ length: 768 }, (_, i) => ((i + seed) % 16) / 16);

  const ids: Record<string, string> = {};

  const connect = async (): Promise<PgClientLike> => {
    const c = new Client({ connectionString: url });
    await c.connect();
    return c as unknown as PgClientLike;
  };
  const silent = { info: () => undefined, error: () => undefined };

  function fakePort(over?: { before?: (texts: string[]) => Promise<void> }) {
    const calls: string[][] = [];
    const port = {
      embedDocument: () => Promise.reject(new Error('unused')),
      embedQuery: () => Promise.reject(new Error('unused')),
      embedDocuments: async (texts: string[]) => {
        calls.push(texts);
        await over?.before?.(texts);
        return texts.map((_, i) => ({ vector: vec(i), model: 'fake-v2-label', dimensions: 768 }));
      },
    } as unknown as EmbeddingPort;
    return { port, calls };
  }
  const deps = (port: EmbeddingPort): BackfillDeps => ({
    connect,
    port,
    logger: silent,
    sleep: async () => undefined,
  });
  const run = (port: EmbeddingPort, extra: Record<string, unknown> = {}) =>
    runEmbeddingsV2Backfill(deps(port), {
      dryRun: false,
      delayMs: 0,
      tenantId: ctx.tenantId,
      ...extra,
    });

  interface V2 {
    v2: string | null;
    model: string | null;
    at: Date | null;
    v1: string | null;
  }
  const v2Of = async (table: string, id: string): Promise<V2> => {
    const rows = await ctx.prisma.$queryRawUnsafe<V2[]>(
      `SELECT embedding_v2::text AS v2, embedding_model_v2 AS model, embedded_at_v2 AS at, embedding::text AS v1 FROM ${table} WHERE id = $1`,
      id,
    );
    return rows[0];
  };

  async function resetV2() {
    await ctx.prisma.$executeRaw`UPDATE memories SET embedding_v2 = NULL, embedding_model_v2 = NULL, embedded_at_v2 = NULL WHERE tenant_id = ${ctx.tenantId}`;
    await ctx.prisma.$executeRaw`UPDATE api_endpoint_embeddings SET embedding_v2 = NULL, embedding_model_v2 = NULL, embedded_at_v2 = NULL WHERE version_id IN (${versionId}, ${oldVersionId}, ${deletedVersionId})`;
  }

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    const seed = await seedMemoryTenant(ctx, { users: ['owner'], teams: ['team'], memberships: [] });
    userId = seed.users.owner;
    teamId = seed.teams.team;

    ids.mem = await insertMemoryRow(ctx, { user_id: userId, title: 'T1', content: 'memory one' });
    ids.memEdited = await insertMemoryRow(ctx, { user_id: userId, title: 'T2', content: 'memory two' });
    ids.memArchived = await insertMemoryRow(ctx, {
      user_id: userId, title: 'A', content: 'archived', archived_at: new Date(),
    });
    ids.memInvalidated = await insertMemoryRow(ctx, {
      user_id: userId, title: 'I', content: 'invalidated', invalidated_at: new Date(), invalidated_by: userId,
    });
    ids.memTeam = await insertMemoryRow(ctx, {
      user_id: userId, team_id: teamId, scope: 'team', title: 'TT', content: 'team memory',
    });
    ids.memBlank = await insertMemoryRow(ctx, { user_id: userId, title: null, content: '   ' });
    ids.memNbsp = await insertMemoryRow(ctx, { user_id: userId, title: null, content: '\u00a0\ufeff' });
    ids.memV1 = await insertMemoryRow(ctx, {
      user_id: userId, title: 'V1', content: 'has v1', embedding: vec(3), embedding_model: 'gemini-embedding-001',
    });

    const mkSpec = async (slug: string, deleted: boolean) => {
      const spec = await ctx.prisma.apiSpecification.create({
        data: {
          tenant_id: ctx.tenantId, team_id: teamId, slug, title: slug, original_title: slug,
          created_by: userId, deleted_at: deleted ? new Date() : null,
        },
      });
      const mkVersion = (v: string) =>
        ctx.prisma.apiVersion.create({
          data: { specification_id: spec.id, version: v, openapi_spec: {}, openapi_version: 'v3_0' as never, created_by: userId },
        });
      return { spec, mkVersion };
    };
    const live = await mkSpec(`live-${randomUUID().slice(0, 8)}`, false);
    const oldV = await live.mkVersion('1.0');
    const curV = await live.mkVersion('2.0');
    await ctx.prisma.apiSpecification.update({ where: { id: live.spec.id }, data: { current_version_id: curV.id } });
    specId = live.spec.id;
    versionId = curV.id;
    oldVersionId = oldV.id;
    const dead = await mkSpec(`dead-${randomUUID().slice(0, 8)}`, true);
    const deadV = await dead.mkVersion('1.0');
    await ctx.prisma.apiSpecification.update({ where: { id: dead.spec.id }, data: { current_version_id: deadV.id } });
    deletedSpecId = dead.spec.id;
    deletedVersionId = deadV.id;

    const ep = (version_id: string, path: string) =>
      ctx.prisma.apiEndpointEmbedding.create({
        data: { version_id, path, method: 'get', summary: 'List', tags: ['x'] },
      });
    ids.ep = (await ep(versionId, '/pets')).id;
    ids.epOld = (await ep(oldVersionId, '/old')).id;
    ids.epDeleted = (await ep(deletedVersionId, '/gone')).id;
  });

  afterAll(async () => {
    if (!ctx) return;
    try {
      const versionIds = [versionId, oldVersionId, deletedVersionId].filter(Boolean);
      await ctx.prisma.apiEndpointEmbedding.deleteMany({ where: { version_id: { in: versionIds } } });
      await ctx.prisma.apiSpecification.updateMany({
        where: { id: { in: [specId, deletedSpecId].filter(Boolean) } },
        data: { current_version_id: null },
      });
      await ctx.prisma.apiVersion.deleteMany({ where: { id: { in: versionIds } } });
      await ctx.prisma.apiSpecification.deleteMany({ where: { id: { in: [specId, deletedSpecId].filter(Boolean) } } });
    } finally {
      await ctx.cleanup();
    }
  });

  beforeEach(async () => {
    await resetV2();
  });

  it('fills both tables with the returned label and leaves non-embeddable rows and v1 alone', async () => {
    const { port, calls } = fakePort();
    const report = await run(port);
    expect(report.exitCode).toBe(0);

    for (const [table, id] of [
      ['memories', ids.mem], ['memories', ids.memEdited], ['memories', ids.memV1], ['memories', ids.memTeam],
      ['api_endpoint_embeddings', ids.ep],
    ] as const) {
      const r = await v2Of(table, id);
      expect(r.v2).not.toBeNull();
      expect(r.model).toBe('fake-v2-label');
      expect(r.at).not.toBeNull();
    }
    for (const [table, id] of [
      ['memories', ids.memArchived], ['memories', ids.memInvalidated],
      ['memories', ids.memBlank], ['memories', ids.memNbsp],
      ['api_endpoint_embeddings', ids.epOld], ['api_endpoint_embeddings', ids.epDeleted],
    ] as const) {
      expect((await v2Of(table, id)).v2).toBeNull();
    }
    // v1 untouched (the row that had it keeps it; the others still have none)
    expect((await v2Of('memories', ids.memV1)).v1).not.toBeNull();
    expect((await v2Of('memories', ids.mem)).v1).toBeNull();
    expect(calls.flat().some((t) => t.includes('archived'))).toBe(false);
  });

  it('a rerun is idempotent: no provider call, same rows', async () => {
    await run(fakePort().port);
    const before = await v2Of('memories', ids.mem);
    const second = fakePort();
    const report = await run(second.port);
    expect(second.calls).toHaveLength(0);
    expect(report.tables.reduce((n, t) => n + t.embedded, 0)).toBe(0);
    expect(await v2Of('memories', ids.mem)).toEqual(before);
  });

  it('two concurrent runs write each row exactly once', async () => {
    const slow = () =>
      fakePort({ before: () => new Promise((r) => setTimeout(r, 300)) });
    const a = slow();
    const b = slow();
    const [ra, rb] = await Promise.all([run(a.port), run(b.port)]);
    const outcomes = [ra.outcome, rb.outcome].sort();
    expect(outcomes).toEqual(['already_running', 'completed']);
    expect(ra.exitCode + rb.exitCode).toBe(0);
    const embedded = [...ra.tables, ...rb.tables].reduce((n, t) => n + t.embedded, 0);
    expect(embedded).toBe(5);
    expect((await v2Of('memories', ids.mem)).model).toBe('fake-v2-label');
  });

  it('a concurrent text edit during the provider call wins; the next run embeds the new text', async () => {
    let edited = false;
    const { port } = fakePort({
      before: async () => {
        if (edited) return;
        edited = true;
        // What a PATCH does: new text, v2 cleared.
        await ctx.prisma.$executeRaw`
          UPDATE memories SET content = 'edited meanwhile', updated_at = now(),
                 embedding_v2 = NULL, embedding_model_v2 = NULL, embedded_at_v2 = NULL
           WHERE id = ${ids.mem}`;
      },
    });
    const report = await run(port, { tables: ['memories'] });
    const mem = report.tables[0];
    expect(mem.skipped_stale).toBe(1);
    expect((await v2Of('memories', ids.mem)).v2).toBeNull();

    const next = fakePort();
    await run(next.port, { tables: ['memories'] });
    expect(next.calls.flat()).toContain('T1\n\nedited meanwhile');
    expect((await v2Of('memories', ids.mem)).v2).not.toBeNull();
  });

  it('a memory dual-written meanwhile is never overwritten', async () => {
    let done = false;
    const { port } = fakePort({
      before: async () => {
        if (done) return;
        done = true;
        await ctx.prisma.$executeRaw`
          UPDATE memories
             SET embedding_v2 = ${`[${vec(5).join(',')}]`}::vector, embedding_model_v2 = 'dual-write-label', embedded_at_v2 = now()
           WHERE id = ${ids.mem}`;
      },
    });
    const report = await run(port, { tables: ['memories'] });
    expect(report.tables[0].skipped_stale).toBe(1);
    expect((await v2Of('memories', ids.mem)).model).toBe('dual-write-label');
  });

  it('a row locked FOR UPDATE by another connection is skipped without waiting, then filled', async () => {
    const other = new Client({ connectionString: url });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [ids.mem]);
      // the lock is held until the COMMIT below: a run that waited on it could never return here
      const { result: report, ms } = await timeMsAsync(() => run(fakePort().port, { tables: ['memories'] }));
      recordMetric('embeddings.backfill-v2.locked-row-skip', ms, 'ms');
      expect(report.exitCode).toBe(0);
      expect((await v2Of('memories', ids.mem)).v2).toBeNull();
      expect((await v2Of('memories', ids.memEdited)).v2).not.toBeNull();
      await other.query('COMMIT');
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await other.end();
    }
    await run(fakePort().port, { tables: ['memories'] });
    expect((await v2Of('memories', ids.mem)).v2).not.toBeNull();
  });

  it('endpoint column drift during the provider call is stale', async () => {
    let done = false;
    const { port } = fakePort({
      before: async () => {
        if (done) return;
        done = true;
        await ctx.prisma.$executeRaw`
          UPDATE api_endpoint_embeddings SET summary = 'Changed', tags = ARRAY['y']::text[] WHERE id = ${ids.ep}`;
      },
    });
    const report = await run(port, { tables: ['api_endpoint_embeddings'] });
    expect(report.tables[0]).toMatchObject({ skipped_stale: 1, embedded: 0 });
    expect((await v2Of('api_endpoint_embeddings', ids.ep)).v2).toBeNull();
  });

  it('a title-only memory edit during the provider call is stale', async () => {
    let done = false;
    const { port } = fakePort({
      before: async () => {
        if (done) return;
        done = true;
        await ctx.prisma.$executeRaw`UPDATE memories SET title = 'New title', updated_at = now() WHERE id = ${ids.memEdited}`;
      },
    });
    const report = await run(port, { tables: ['memories'] });
    expect(report.tables[0].skipped_stale).toBe(1);
    expect((await v2Of('memories', ids.memEdited)).v2).toBeNull();
  });

  it('dry run counts and writes nothing', async () => {
    const { port, calls } = fakePort();
    const report = await runEmbeddingsV2Backfill(deps(port), { dryRun: true, tenantId: ctx.tenantId });
    expect(report.tables.map((t) => t.candidates)).toEqual([4, 1]);
    expect(calls).toHaveLength(0);
    expect((await v2Of('memories', ids.mem)).v2).toBeNull();
  });
});
