import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { buildMemoryIdentity, memoryIdentityLockKey } from '../../../../modules/memories/domain/normalize.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-36.12 (AC-17, AC-35, D-20): the advisory-lock key and the twin probe of a save use the SAME
 * identity (tenant, user, normalized title, normalized content hash, sorted normalized tags); the
 * LLM-classified team is not part of it. CI-only (skips without OAUTH_DATABASE_URL, pgvector there).
 * MemoriesRepository, EmbeddingsRepository.updateMemoryEmbedding, SmartMemoryService and Postgres
 * are real; the embedder, resolver, classifiers and similarity search are fakes (as in
 * vector-write.spec.ts). Two independent connections (ctx.prisma / ctx.second()) race the saves.
 *
 *   1. first save lands in team T, a retry classified personal -> noop on the SAME row;
 *   2. the reverse;
 *   3. same text, different tags -> a second row;
 *   4. tag order / case-free whitespace / duplicates, title and content whitespace -> same identity;
 *   5. two truly concurrent identical saves with differing classified teams -> exactly ONE row;
 *   6. another user's identical text never matches (it creates its own row);
 *   7. an archived or an invalidated twin is not a match;
 *   8. UPDATE then a retry with the resolver forced to ADD -> noop contained_noop, no new row, no LLM;
 *   7b-d. A twin in a team the saver left or with NULL team_id, an identical row of another
 *      tenant, and a NULL-title row: tags/addendum cases with the row among the candidates (A, B, A too);
 *   9. lock identity by behaviour: a held advisory lock for the identity blocks a save of that text
 *      whatever team it classifies to, and does not block the same text with other tags.
 */
describeMemoryDb('save identity: lock key and twin probe (real DB)', () => {
  jest.setTimeout(60_000);

  let ctx: MemoryDbContext;
  let seed: MemorySeed;

  const DIMS = 768;
  const vec = (offset: number) => Array.from({ length: DIMS }, (_, i) => ((i + offset) % 16) / 16);
  const literal = (v: number[]) => `[${v.join(',')}]`;

  type Resolution = Record<string, unknown>;
  const ADD: Resolution = { action: 'ADD', confidence: 1, source: 'llm' };

  const build = async (
    client: PrismaClient,
    opts: { candidates?: () => Promise<unknown[]>; resolve?: jest.Mock } = {},
  ) => {
    const resolve = opts.resolve ?? jest.fn(async () => ADD);
    const embeddings = new EmbeddingsRepository(client as unknown as PrismaService);
    const moduleRef = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        MemoriesRepository,
        MemoryRelationsRepository,
        { provide: PrismaService, useValue: client },
        { provide: RelationClassifierService, useValue: { classifyAndLink: jest.fn().mockResolvedValue([]) } },
        { provide: ConflictResolverService, useValue: { resolve } },
        { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
        { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
        {
          provide: EmbeddingsService,
          useValue: {
            generateDocumentEmbedding: jest.fn(async () => {
              await new Promise((r) => setTimeout(r, 20));
              return vec(1);
            }),
            formatEmbeddingForPg: jest.fn((v: number[]) => literal(v)),
          },
        },
        {
          provide: EmbeddingsRepository,
          useValue: {
            searchSimilarMemories: jest.fn(async () => (opts.candidates ? opts.candidates() : [])),
            updateMemoryEmbedding: embeddings.updateMemoryEmbedding.bind(embeddings),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: RerankerService, useValue: { rerank: jest.fn() } },
      ],
    }).compile();
    return { smart: moduleRef.get(SmartMemoryService), resolve };
  };

  /** team: classified into team T (sector knowledge is a team sector); personal: no usable team. */
  const saveCtx = (user: string, placement: 'team' | 'personal') => ({
    userId: seed.users[user],
    activeTeamId: placement === 'team' ? seed.teams.team : null,
    tenantId: seed.tenantId,
    // Membership, not placement: the saver is always a member of `team` (twin visibility).
    teamIds: [seed.teams.team],
  });
  const dtoOf = (over: Record<string, unknown> = {}) => ({
    title: 'Identity title',
    content: 'Identity content for the retry tests',
    tags: ['alpha'],
    sector: 'knowledge',
    ...over,
  });
  const rowsOf = (user: string, content: string) =>
    ctx.prisma.memory.findMany({ where: { tenant_id: seed.tenantId, user_id: seed.users[user], content }, orderBy: { created_at: 'asc' } });

  let uniq = 0;
  /** Unique content per case: cases share one tenant and must not see each other's rows. */
  const fresh = (label: string) => `${label} content ${++uniq} for the identity spec`;

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['author', 'other'],
      teams: ['team', 'left'],
      memberships: [
        { user: 'author', team: 'team' },
        { user: 'other', team: 'team' },
        { user: 'other', team: 'left' }, // the author is NOT in `left` (left it / never was)
      ],
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('1. a first save that landed in team T and a retry classified personal are the same row (noop)', async () => {
    const { smart } = await build(ctx.prisma);
    const dto = dtoOf({ content: fresh('team-then-personal') });

    const first = await smart.save(saveCtx('author', 'team'), dto as never);
    const retry = await smart.save(saveCtx('author', 'personal'), dto as never);

    expect(first.action).toBe('created');
    expect(first.scope).toBe('team');
    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(first.memoryId);
    const rows = await rowsOf('author', dto.content);
    expect(rows).toHaveLength(1);
    expect(rows[0].team_id).toBe(seed.teams.team);
  });

  it('2. the reverse: personal first, retry classified to team T is the same row', async () => {
    const { smart } = await build(ctx.prisma);
    const dto = dtoOf({ content: fresh('personal-then-team') });

    const first = await smart.save(saveCtx('author', 'personal'), dto as never);
    const retry = await smart.save(saveCtx('author', 'team'), dto as never);

    expect(first.scope).toBe('personal');
    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(first.memoryId);
    expect(await rowsOf('author', dto.content)).toHaveLength(1);
  });

  it('3. the same text with different tags is new information: a second row', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('tags');

    const first = await smart.save(saveCtx('author', 'personal'), dtoOf({ content, tags: ['alpha'] }) as never);
    const second = await smart.save(saveCtx('author', 'personal'), dtoOf({ content, tags: ['alpha', 'beta'] }) as never);

    expect(first.action).toBe('created');
    expect(second.action).toBe('created');
    expect(second.memoryId).not.toBe(first.memoryId);
    expect(await rowsOf('author', content)).toHaveLength(2);
  });

  it('4. tag order, duplicates and padding, and title / content whitespace differences are the same identity', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('normalize');

    const first = await smart.save(
      saveCtx('author', 'personal'),
      dtoOf({ title: 'Norm Title', content, tags: ['b', 'a'] }) as never,
    );
    const retry = await smart.save(
      saveCtx('author', 'personal'),
      dtoOf({ title: '  Norm   Title ', content: `${content.replace(/ /g, '  ')}\n`, tags: [' a', 'b ', 'a'] }) as never,
    );

    expect(first.action).toBe('created');
    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(first.memoryId);
    expect(await ctx.prisma.memory.count({ where: { tenant_id: seed.tenantId, user_id: seed.users.author, title: 'Norm Title' } })).toBe(1);
  });

  it('5. two concurrent identical saves with differing classified teams, both queued on the identity lock, leave exactly ONE row', async () => {
    const a = await build(ctx.prisma);
    const b = await build(ctx.second());
    const dto = dtoOf({ content: fresh('concurrent') });
    const key = memoryIdentityLockKey(
      buildMemoryIdentity({ tenantId: seed.tenantId, userId: seed.users.author, title: dto.title, content: dto.content, tags: dto.tags as string[] }),
    );
    await Promise.all([ctx.prisma.$queryRaw`SELECT 1`, ctx.second().$queryRaw`SELECT 1`]);

    // Deterministic race: an outside holder owns the identity lock, both saves are started and
    // wait on it (not on a timing luck), then the lock is released and both contend at once.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = ctx.second().$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        locked();
        await held;
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
    await lockTaken;
    const both = Promise.all([
      a.smart.save(saveCtx('author', 'team'), dto as never),
      b.smart.save(saveCtx('author', 'personal'), dto as never),
    ]);
    await new Promise((r) => setTimeout(r, 600));
    release();
    await holder;
    const [x, y] = await both;

    expect([x.action, y.action].sort()).toEqual(['created', 'noop']);
    expect(x.memoryId).toBe(y.memoryId);
    expect(await rowsOf('author', dto.content)).toHaveLength(1);
  });

  it('6. another user\'s identical text never matches: the saver gets their own row', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('other-user');
    const otherRow = await insertMemoryRow(ctx, {
      user_id: seed.users.other,
      title: 'Identity title',
      content,
      tags: ['alpha'],
      team_id: seed.teams.team,
      scope: 'team',
      embedding: vec(1),
    });

    const result = await smart.save(saveCtx('author', 'team'), dtoOf({ content }) as never);

    expect(result.action).toBe('created');
    expect(result.memoryId).not.toBe(otherRow);
    expect(await rowsOf('author', content)).toHaveLength(1);
    expect(await rowsOf('other', content)).toHaveLength(1);
  });

  it('7. an archived or an invalidated twin is not a match', async () => {
    const { smart } = await build(ctx.prisma);
    const archivedContent = fresh('archived');
    const invalidatedContent = fresh('invalidated');
    await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: 'Identity title',
      content: archivedContent,
      tags: ['alpha'],
      archived_at: new Date(),
      embedding: vec(1),
    });
    await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: 'Identity title',
      content: invalidatedContent,
      tags: ['alpha'],
      invalidated_at: new Date(),
      invalidated_by: seed.users.author,
      embedding: vec(1),
    });

    const a = await smart.save(saveCtx('author', 'personal'), dtoOf({ content: archivedContent }) as never);
    const i = await smart.save(saveCtx('author', 'personal'), dtoOf({ content: invalidatedContent }) as never);

    expect(a.action).toBe('created');
    expect(i.action).toBe('created');
    expect(await rowsOf('author', archivedContent)).toHaveLength(2);
    expect(await rowsOf('author', invalidatedContent)).toHaveLength(2);
  });

  it('twin NULL embedding is still repaired by the saver\'s identical retry (ALY-36.11 contract kept)', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('null-twin');
    const dto = dtoOf({ content });
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: dto.title,
      content,
      tags: dto.tags,
      team_id: seed.teams.team,
      scope: 'team',
    });

    const retry = await smart.save(saveCtx('author', 'personal'), dto as never);

    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(id);
    const [row] = await ctx.prisma.$queryRaw<Array<{ missing: boolean }>>`SELECT (embedding IS NULL) AS missing FROM memories WHERE id = ${id}`;
    expect(row.missing).toBe(false);
  });

  it('7b. a twin in a team the saver is not in (left it), or a team row with NULL team_id, is not a match', async () => {
    const { smart } = await build(ctx.prisma);
    const leftContent = fresh('left-team');
    const nullTeamContent = fresh('null-team');
    await insertMemoryRow(ctx, {
      user_id: seed.users.author, title: 'Identity title', content: leftContent, tags: ['alpha'],
      scope: 'team', team_id: seed.teams.left, embedding: vec(1),
    });
    await insertMemoryRow(ctx, {
      user_id: seed.users.author, title: 'Identity title', content: nullTeamContent, tags: ['alpha'],
      scope: 'team', team_id: null, embedding: vec(1),
    });

    const left = await smart.save(saveCtx('author', 'team'), dtoOf({ content: leftContent }) as never);
    const nullTeam = await smart.save(saveCtx('author', 'personal'), dtoOf({ content: nullTeamContent }) as never);

    expect(left.action).toBe('created');
    expect(nullTeam.action).toBe('created');
    expect(await rowsOf('author', leftContent)).toHaveLength(2);
    expect(await rowsOf('author', nullTeamContent)).toHaveLength(2);
  });

  it('7c. an identical memory in ANOTHER tenant never matches', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('cross-tenant');
    const otherCtx = await createMemoryDbContext();
    try {
      await seedMemoryTenant(otherCtx, { users: ['someone'], teams: [], memberships: [] });
      // Same saver id, same title/content/tags, but a row of the OTHER tenant.
      await insertMemoryRow(otherCtx, {
        user_id: seed.users.author, title: 'Identity title', content, tags: ['alpha'], embedding: vec(1),
      });

      const result = await smart.save(saveCtx('author', 'personal'), dtoOf({ content }) as never);

      expect(result.action).toBe('created');
      expect(await rowsOf('author', content)).toHaveLength(1);
    } finally {
      await otherCtx.cleanup();
    }
  });

  it('7d. a legacy NULL-title twin matches a save with an empty title', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('null-title');
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.author, title: null, content, tags: ['alpha'], embedding: vec(1),
    });

    const result = await smart.save(saveCtx('author', 'personal'), dtoOf({ title: '', content }) as never);

    expect(result.action).toBe('noop');
    expect(result.memoryId).toBe(id);
  });

  describe('with the saved row among the similarity candidates', () => {
    const candidatesOf = (id: string) => async () => {
      const [row] = await ctx.prisma.$queryRaw<Array<{ title: string; content: string; len: number }>>`
        SELECT title, LEFT(content, 500) AS content, char_length(content)::int AS len FROM memories WHERE id = ${id}`;
      return [{ id, title: row.title, content: row.content, content_length: row.len, similarity: 0.95, scope: 'personal' }];
    };

    it('(i) same text, tags [a] then [a, b]: created; (ii) re-saved with the same tags: noop through the twin', async () => {
      const content = fresh('shd01-tags');
      const plain = await build(ctx.prisma);
      const first = await plain.smart.save(saveCtx('author', 'personal'), dtoOf({ content, tags: ['a'] }) as never);
      const { smart } = await build(ctx.prisma, { candidates: candidatesOf(first.memoryId as string) });

      const moreTags = await smart.save(saveCtx('author', 'personal'), dtoOf({ content, tags: ['a', 'b'] }) as never);
      const again = await smart.save(saveCtx('author', 'personal'), dtoOf({ content, tags: ['a'] }) as never);

      expect(moreTags.action).toBe('created');
      expect(again.action).toBe('noop');
      expect(again.memoryId).toBe(first.memoryId);
      expect(await rowsOf('author', content)).toHaveLength(2);
    });

    it('(iv) the same addendum after an UPDATE with an extra tag is not swallowed; with the same tags it is', async () => {
      const base = Array.from({ length: 300 }, (_, i) => `v${i}`).join(' ');
      const id = await insertMemoryRow(ctx, {
        user_id: seed.users.author, title: 'Tag target', content: base, tags: ['alpha'], embedding: vec(2),
      });
      const addendum = 'the audit window moves to the first week of June';
      const updater = await build(ctx.prisma, {
        candidates: candidatesOf(id),
        resolve: jest.fn(async () => ({ action: 'UPDATE', targetMemoryId: id, confidence: 0.95, source: 'llm' })),
      });
      await updater.smart.save(saveCtx('author', 'personal'), dtoOf({ title: 'X', content: addendum, tags: ['z'] }) as never);
      const { smart } = await build(ctx.prisma, { candidates: candidatesOf(id) });

      const extraTag = await smart.save(saveCtx('author', 'personal'), dtoOf({ title: 'X', content: addendum, tags: ['z', 'brand-new'] }) as never);
      const sameTags = await smart.save(saveCtx('author', 'personal'), dtoOf({ title: 'X', content: addendum, tags: ['z'] }) as never);

      expect(extraTag.action).toBe('created');
      expect(sameTags.action).toBe('noop');
      expect(sameTags.memoryId).toBe(id);
    });

    it('A, B, A: B appends after A, A again appends a new section (not the last body), a retry of A is noop, a distinct C appends', async () => {
      const base = Array.from({ length: 300 }, (_, i) => `u${i}`).join(' ');
      const id = await insertMemoryRow(ctx, {
        user_id: seed.users.author, title: 'ABA target', content: base, tags: ['alpha'], embedding: vec(2),
      });
      const updater = await build(ctx.prisma, {
        candidates: candidatesOf(id),
        resolve: jest.fn(async () => ({ action: 'UPDATE', targetMemoryId: id, confidence: 0.95, source: 'llm' })),
      });
      const save = (text: string) =>
        updater.smart.save(saveCtx('author', 'personal'), dtoOf({ title: 'Y', content: text, tags: [] }) as never);
      const A = 'first addendum about the vendor contract';
      const B = 'second addendum about the pricing sheet';
      const C = 'third addendum about the renewal date';
      const sections = async () => ((await ctx.prisma.memory.findUniqueOrThrow({ where: { id } })).content.match(/\*\*Update \(/g) ?? []).length;

      expect((await save(A)).action).toBe('updated');
      expect((await save(B)).action).toBe('updated');
      expect((await save(A)).action).toBe('updated'); // A is not the LAST body any more
      expect(await sections()).toBe(3);
      expect((await save(A)).action).toBe('noop'); // retry of the last section
      expect((await save(C)).action).toBe('updated');
      expect(await sections()).toBe(4);
    });
  });

  it('8. a retry after an UPDATE with the resolver forced to ADD is noop contained_noop: no new row, no resolver call', async () => {
    const base = Array.from({ length: 300 }, (_, i) => `w${i}`).join(' '); // > 500 chars: the addendum lands past the snippet
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: 'Update target',
      content: base,
      tags: ['alpha'],
      embedding: vec(2),
    });
    const candidates = async () => {
      const [row] = await ctx.prisma.$queryRaw<Array<{ content: string; len: number }>>`
        SELECT LEFT(content, 500) AS content, char_length(content)::int AS len FROM memories WHERE id = ${id}`;
      return [{ id, title: 'Update target', content: row.content, content_length: row.len, similarity: 0.85, scope: 'personal' }];
    };
    const addendum = 'the rollout moves to the second week of March';

    const updater = await build(ctx.prisma, {
      candidates,
      resolve: jest.fn(async () => ({ action: 'UPDATE', targetMemoryId: id, confidence: 0.95, source: 'llm' })),
    });
    const updated = await updater.smart.save(saveCtx('author', 'personal'), dtoOf({ title: 'Other', content: addendum, tags: ['z'] }) as never);
    expect(updated.action).toBe('updated');
    const afterUpdate = await ctx.prisma.memory.findUniqueOrThrow({ where: { id } });
    expect(afterUpdate.content).toContain(addendum);
    const rowCount = await ctx.prisma.memory.count({ where: { tenant_id: seed.tenantId } });

    const retrier = await build(ctx.prisma, { candidates, resolve: jest.fn(async () => ADD) });
    const retry = await retrier.smart.save(saveCtx('author', 'personal'), dtoOf({ title: 'Other', content: addendum, tags: ['z'] }) as never);

    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(id);
    expect(retrier.resolve).not.toHaveBeenCalled();
    expect(await ctx.prisma.memory.count({ where: { tenant_id: seed.tenantId } })).toBe(rowCount);
    expect((await ctx.prisma.memory.findUniqueOrThrow({ where: { id } })).content).toBe(afterUpdate.content);
  });

  it('9. lock identity by behaviour: a held advisory lock for the identity blocks a save of that text whatever team it classifies to, and not the same text with other tags', async () => {
    const { smart } = await build(ctx.prisma);
    const content = fresh('lock-identity');
    const dto = dtoOf({ content, tags: ['alpha'] });
    const key = memoryIdentityLockKey(
      buildMemoryIdentity({ tenantId: seed.tenantId, userId: seed.users.author, title: dto.title, content, tags: ['alpha'] }),
    );

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = ctx.second().$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        locked();
        await held;
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
    await lockTaken;

    const settled = { value: false };
    const blocked = smart.save(saveCtx('author', 'team'), dto as never).then((r) => {
      settled.value = true;
      return r;
    });
    const unrelated = await smart.save(
      saveCtx('author', 'personal'),
      dtoOf({ content, tags: ['alpha', 'other-tag'] }) as never,
    );
    await new Promise((r) => setTimeout(r, 700));

    expect(unrelated.action).toBe('created'); // different tags: different identity, not blocked
    expect(settled.value).toBe(false); // same identity, other classified team: blocked on the same lock

    release();
    await holder;
    const result = await blocked;
    expect(result.action).toBe('created');
    expect(await rowsOf('author', content)).toHaveLength(2);
  });
});
