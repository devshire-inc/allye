import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { MemoryDbContext, MemorySeed, createMemoryDbContext, describeMemoryDb, insertMemoryRow, seedMemoryTenant } from './harness.js';

/**
 * ALY-342 AC-04 to AC-07, AC-17, AC-22: the memory limit on a real save, with a plan of 2 memories. Real: SmartMemoryService,
 * both repositories, the plan service and PostgreSQL. Stood in: the embedder, the similarity search and the resolver, which
 * says what a save does. Needs the disposable loopback *_oauth_test database; a skipped run is never evidence.
 */
describeMemoryDb('the memory limit of a plan (real DB)', () => {
  jest.setTimeout(60_000);

  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let planId: string;

  const vector = Array.from({ length: 768 }, () => 0.5);
  type Resolution = { action: 'ADD' | 'UPDATE' | 'SUPERSEDE'; target?: string };

  /** The save service on one connection, with a resolver that always answers `resolution`. */
  const smart = (resolution: Resolution = { action: 'ADD' }, client: PrismaClient = ctx.prisma, relations?: object) => {
    const prisma = client as unknown as PrismaService;
    const candidates = async () => {
      if (!resolution.target) return [];
      const row = await client.memory.findUniqueOrThrow({ where: { id: resolution.target } });
      return [{ id: row.id, title: row.title, content: row.content, content_length: row.content.length, similarity: 0.9, scope: row.scope, owned: row.user_id === seed.users.author }];
    };
    return new SmartMemoryService(
      prisma,
      new MemoriesRepository(prisma),
      (relations ?? new MemoryRelationsRepository(prisma)) as never,
      { classifyAndLink: async () => [] } as never,
      { resolve: async () => ({ action: resolution.action, targetMemoryId: resolution.target, confidence: 0.95, source: 'llm' }) } as never,
      {} as never,
      { autoLinkSkills: async () => 0 } as never,
      { generateDocumentEmbedding: async () => vector, formatEmbeddingForPg: (v: number[]) => `[${v.join(',')}]` } as never,
      { searchSimilarMemories: candidates, updateMemoryEmbedding: new EmbeddingsRepository(prisma).updateMemoryEmbedding.bind(new EmbeddingsRepository(prisma)) } as never,
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
      undefined,
      undefined,
      new PlanLimitsService(prisma),
    );
  };
  const save = (service: SmartMemoryService, content: string) =>
    service.save(
      { userId: seed.users.author, activeTeamId: seed.teams.team, tenantId: seed.tenantId, teamIds: [seed.teams.team] } as never,
      { title: 'T', content, tags: ['a'], sector: 'knowledge' } as never,
    );
  /** Holds the plan lock until both creations wait for it, so they meet for certain. */
  const together = async (...creations: Array<() => Promise<unknown>>) => {
    let answers: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await ctx.prisma.$transaction(async (tx) => {
      await new PlanUsageRepository().lock(tx, seed.tenantId, 'max_memories');
      answers = Promise.allSettled(creations.map((create) => create()));
      let waiting = 0;
      for (let tries = 0; waiting < creations.length && tries < 150; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const [row] = await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        waiting = row.n;
      }
      expect(waiting).toBe(creations.length);
    });
    return answers!;
  };
  const row = (content: string, user = 'author') =>
    insertMemoryRow(ctx, { user_id: seed.users[user], title: 'T', content, tags: ['a'], scope: 'team', team_id: seed.teams.team, embedding: vector });
  const current = async () =>
    (await ctx.prisma.memory.findMany({ where: { tenant_id: seed.tenantId, archived_at: null, invalidated_at: null }, select: { id: true } })).map((m) => m.id);
  const relationTypes = async (source_id: string) =>
    (await ctx.prisma.memoryRelation.findMany({ where: { source_id }, select: { relation_type: true, target_id: true } })).map((r) => [r.relation_type, r.target_id]);
  const REFUSED = { status: 403, response: { code: 'PLAN_LIMIT_REACHED', details: { feature: 'max_memories', limit: 2 } } };

  beforeEach(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['author', 'other'],
      teams: ['team'],
      memberships: [{ user: 'author', team: 'team' }, { user: 'other', team: 'team' }],
    });
    planId = (await ctx.prisma.plan.create({ data: { name: `memories ${randomUUID()}`, type: 'free', plan_features: { create: { feature_name: 'max_memories', limit_value: 2 } } } })).id;
    await ctx.prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: planId } });
  });
  afterEach(async () => {
    const other = new PrismaClient({ datasourceUrl: process.env.OAUTH_DATABASE_URL });
    await ctx.cleanup();
    await other.planFeature.deleteMany({ where: { plan_id: planId } });
    await other.plan.delete({ where: { id: planId } });
    await other.$disconnect();
    jest.restoreAllMocks();
  });

  it('AC-04, AC-07: refuses one more at the limit; archived and replaced ones do not count, and a deleted one frees a place', async () => {
    await insertMemoryRow(ctx, { user_id: seed.users.author, content: 'archived', archived_at: new Date() });
    await insertMemoryRow(ctx, { user_id: seed.users.author, content: 'replaced', invalidated_at: new Date() });
    await row('one');
    expect((await save(smart(), 'two')).action).toBe('created');
    const before = await current();

    await expect(save(smart(), 'three')).rejects.toMatchObject(REFUSED);
    expect(await current()).toEqual(before);

    await ctx.prisma.memory.delete({ where: { id: before[0] } });
    expect((await save(smart(), 'three')).action).toBe('created');
  });

  it.each([['at', 0], ['above', 1]])('AC-05: %s the limit a save that is known, merged or replaces an own memory works and the count stays', async (_where, extra) => {
    const known = await row('known text');
    const own = await row('own text of the saver');
    for (let i = 0; i < extra; i += 1) await row(`extra ${i}`);

    expect(await save(smart(), 'known text')).toMatchObject({ action: 'noop', memoryId: known });
    expect(await save(smart({ action: 'UPDATE', target: own }), 'a completely different addition to it')).toMatchObject({ action: 'updated', memoryId: own });
    const replacement = await save(smart({ action: 'SUPERSEDE', target: own }), 'the text that takes its place from now on');

    expect(replacement).toMatchObject({ action: 'superseded', supersededMemoryId: own });
    expect(await current()).toHaveLength(2 + extra);
    expect(await ctx.prisma.memory.findUniqueOrThrow({ where: { id: own } })).toMatchObject({ invalidated_by: replacement.memoryId });
    expect(await relationTypes(replacement.memoryId!)).toEqual([['supersedes', own]]);
  });

  it('AC-06: refuses to replace the memory of another person, or to merge what does not fit, and changes nothing', async () => {
    const foreign = await row('text of a colleague', 'other');
    const long = await row('x'.repeat(200_000));
    const before = await ctx.prisma.memory.findMany({ where: { tenant_id: seed.tenantId }, orderBy: { id: 'asc' } });

    await expect(save(smart({ action: 'SUPERSEDE', target: foreign }), 'my own view on it')).rejects.toMatchObject(REFUSED);
    await expect(save(smart({ action: 'UPDATE', target: long }), 'one more section for the long one')).rejects.toMatchObject(REFUSED);

    expect(await ctx.prisma.memory.findMany({ where: { tenant_id: seed.tenantId }, orderBy: { id: 'asc' } })).toEqual(before);

    // with a free place the same save keeps the colleague's memory and adds one that contradicts it
    await ctx.prisma.memory.delete({ where: { id: long } });
    const added = await save(smart({ action: 'SUPERSEDE', target: foreign }), 'my own view on it');
    expect(added.action).toBe('created');
    expect(await relationTypes(added.memoryId!)).toEqual([['contradicts', foreign]]);
  });

  it('AC-17: of two saves for the last place exactly one works', async () => {
    await row('one');
    const answers = await together(() => save(smart(), 'left'), () => save(smart({ action: 'ADD' }, ctx.second()), 'right'));

    expect(answers.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(answers.find((a) => a.status === 'rejected')).toMatchObject({ reason: REFUSED });
    expect(await current()).toHaveLength(2);
  });

  it('AC-22: a replacement that fails after the old memory was marked leaves everything as it was, and can be sent again', async () => {
    const own = await row('own text of the saver');
    const failing = { createMany: async () => { throw new Error('connection lost'); } };

    await expect(save(smart({ action: 'SUPERSEDE', target: own }, ctx.prisma, failing), 'the new text')).rejects.toMatchObject({ status: 503, response: { code: 'SAVE_BUSY' } });
    expect(await current()).toEqual([own]);
    expect(await ctx.prisma.memory.count({ where: { tenant_id: seed.tenantId } })).toBe(1);

    expect((await save(smart({ action: 'SUPERSEDE', target: own }), 'the new text')).action).toBe('superseded');
  });

  it('A, B, A: a text that was replaced is not "already known" when it is saved again', async () => {
    const a = await row('text A');
    const b = await save(smart({ action: 'SUPERSEDE', target: a }), 'text B');
    const again = await save(smart({ action: 'SUPERSEDE', target: b.memoryId! }), 'text A');

    expect(again).toMatchObject({ action: 'superseded', supersededMemoryId: b.memoryId });
    expect(again.memoryId).not.toBe(a);
    expect(await current()).toEqual([again.memoryId]);
  });
});
