import { randomUUID } from 'node:crypto';
import { TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import {
  MemoryAccessPolicy,
  MemoryVisibilityScope,
} from '../../../../modules/memories/domain/memory-access.policy.js';
import {
  MemoriesRepository,
  MemoryListOptions,
} from '../../../../modules/memories/infrastructure/memories.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
  setSearchVector,
} from './harness.js';

/**
 * ALY-36.17 (AC-23 caps are DTO/unit tests; this file is the SQL half): the tag filter runs before
 * the LIMIT (AC-25), the candidate SQL and the text fallback use the one visibility predicate with
 * its tenant clause and honour invalidated rows and the sector (AC-28, AC-04). CI-only (skips
 * without OAUTH_DATABASE_URL); pgvector is real, search_vector is set by hand (plain column under
 * db push). Each group owns its tenant.
 *
 * Vectors: the query is e0 of a 768-dim space and row i is e0 + 0.02*i*e1, so cosine similarity to
 * the query strictly decreases with i: rank is the index.
 */
describeMemoryDb('search filters and text fallback (real DB)', () => {
  jest.setTimeout(60_000);

  const DIMS = 768;
  const rowVector = (i: number): number[] => {
    const v = new Array<number>(DIMS).fill(0);
    v[0] = 1;
    v[1] = 0.02 * i;
    return v;
  };
  const queryVector = rowVector(0);
  const queryLiteral = `[${queryVector.join(',')}]`;
  const policy = new MemoryAccessPolicy();

  interface Fixture {
    ctx: MemoryDbContext;
    seed: MemorySeed;
    repo: MemoriesRepository;
    embeddings: EmbeddingsRepository;
    ids: Record<string, string>;
    insert(label: string, row: Omit<Parameters<typeof insertMemoryRow>[1], 'content'> & { rank?: number; content?: string }): Promise<void>;
    labels(rows: Array<{ id: string }>): string[];
  }

  async function createFixture(): Promise<Fixture> {
    const ctx = await createMemoryDbContext();
    const seed = await seedMemoryTenant(ctx, {
      users: ['me', 'mate', 'outsider'],
      teams: ['t1', 't2'],
      memberships: [
        { user: 'me', team: 't1', role: TeamRole.member },
        { user: 'mate', team: 't1', role: TeamRole.member },
        { user: 'outsider', team: 't2', role: TeamRole.member },
      ],
    });
    const ids: Record<string, string> = {};
    const fixture: Fixture = {
      ctx,
      seed,
      ids,
      repo: new MemoriesRepository(ctx.prisma as unknown as PrismaService),
      embeddings: new EmbeddingsRepository(ctx.prisma as unknown as PrismaService),
      async insert(label, { rank = 0, content, ...row }) {
        ids[label] = await insertMemoryRow(ctx, {
          title: label,
          content: content ?? `zebra ${label}`,
          embedding: rowVector(rank),
          ...row,
        });
        await setSearchVector(ctx, ids[label]);
      },
      labels(rows) {
        const byId = new Map(Object.entries(ids).map(([label, id]) => [id, label]));
        return rows.map((r) => byId.get(r.id) ?? r.id);
      },
    };
    return fixture;
  }

  describe('tag filter before the LIMIT (AC-25)', () => {
    let f: Fixture;

    beforeAll(async () => {
      f = await createFixture();
      // 30 rows ranked by similarity; only the 25th (index 24) has the tag.
      for (let i = 0; i < 30; i++) {
        await f.insert(`r${String(i).padStart(2, '0')}`, {
          user_id: f.seed.users.me,
          rank: i,
          tags: i === 24 ? ['target', 'other'] : ['noise'],
        });
      }
      await f.insert('react', { user_id: f.seed.users.me, rank: 30, tags: ['React'] });
      await f.insert('vue', { user_id: f.seed.users.me, rank: 31, tags: ['vue'] });
      await f.insert('svelte', { user_id: f.seed.users.me, rank: 32, tags: ['Svelte', 'Kit'] });
      await f.insert('evil', { user_id: f.seed.users.me, rank: 33, tags: ["x'); DROP TABLE memories;--"] });
    });

    afterAll(async () => {
      await f.ctx.cleanup();
    });

    const vector = (tags: string[], limit = 5) =>
      f.embeddings.searchMemoriesLight(f.seed.users.me, queryLiteral, limit, 0.5, false, [], null, f.seed.tenantId, tags);
    const fts = (tags: string[], limit = 5) =>
      f.embeddings.searchMemoriesFts(f.seed.users.me, 'zebra', limit, false, [], null, f.seed.tenantId, tags);

    it('1. a match ranked 25th is returned with limit 5 (the old post-limit filter returned none)', async () => {
      expect(f.labels(await vector([]))).toEqual(['r00', 'r01', 'r02', 'r03', 'r04']);
      expect(f.labels(await vector(['target']))).toEqual(['r24']);
      expect(f.labels(await fts(['target']))).toEqual(['r24']);
    });

    it('2. the filter is case-insensitive and any-match', async () => {
      expect(f.labels(await vector(['react', 'SVELTE'], 10)).sort()).toEqual(['react', 'svelte']);
      expect(f.labels(await fts(['REACT', 'nothing'], 10))).toEqual(['react']);
      expect(f.labels(await vector(['kit'], 10))).toEqual(['svelte']);
    });

    it('2. a tag with SQL metacharacters is a plain bound value', async () => {
      const evil = "x'); DROP TABLE memories;--";
      expect(f.labels(await vector([evil]))).toEqual(['evil']);
      expect(f.labels(await vector(["' OR 1=1 --"], 10))).toEqual([]);
      expect(await f.ctx.prisma.memory.count({ where: { tenant_id: f.seed.tenantId } })).toBe(34);
    });

    it('no tags means no tag predicate', async () => {
      expect(await vector([], 100)).toHaveLength(34);
    });
  });

  describe('text fallback and list: invalidated, sector, tenant, union (AC-28, AC-04)', () => {
    let f: Fixture;
    let scope: MemoryVisibilityScope;
    const fallback = (over: Partial<MemoryListOptions> = {}): MemoryListOptions => ({
      includeContent: false,
      limit: 100,
      offset: 0,
      query: 'zebra',
      includeTeam: true,
      tagsIgnoreCase: true,
      tenantId: f.seed.tenantId,
      teamIds: [f.seed.teams.t1],
      ...over,
    });

    beforeAll(async () => {
      f = await createFixture();
      const { me, mate, outsider } = f.seed.users;
      const { t1, t2 } = f.seed.teams;
      await f.insert('pOwn', { user_id: me, sector: 'knowledge', tags: ['Alpha'] });
      await f.insert('pOwnDecision', { user_id: me, sector: 'decisions', tags: ['beta'] });
      await f.insert('pInval', { user_id: me, invalidated_at: new Date('2026-03-02T00:00:00Z') });
      await f.insert('pArchived', { user_id: me, archived_at: new Date('2026-03-02T00:00:00Z') });
      await f.insert('pMate', { user_id: mate });
      await f.insert('tMate', { user_id: mate, scope: 'team', team_id: t1, sector: 'decisions' });
      await f.insert('tMateInval', { user_id: mate, scope: 'team', team_id: t1, invalidated_at: new Date('2026-03-02T00:00:00Z') });
      await f.insert('tOtherTeam', { user_id: outsider, scope: 'team', team_id: t2 });
      await f.insert('tMateTagged', { user_id: mate, scope: 'team', team_id: t1, tags: ['Shared'] });
      await f.insert('tOtherTeamTagged', { user_id: outsider, scope: 'team', team_id: t2, tags: ['shared'] });
      // Same tenant-less look, other tenant: same user id and scope, only tenant_id differs.
      await f.insert('pOwnForeignTenant', { user_id: me });
      await f.insert('tMateForeignTenant', { user_id: mate, scope: 'team', team_id: t1 });
      for (const label of ['pOwnForeignTenant', 'tMateForeignTenant']) {
        await f.ctx.prisma.$executeRaw`UPDATE memories SET tenant_id = ${randomUUID()} WHERE id = ${f.ids[label]}`;
      }
      scope = { userId: me, tenantId: f.seed.tenantId, teamIds: [t1] };
    });

    afterAll(async () => {
      // The foreign-tenant rows are removed by user id in cleanup.
      await f.ctx.cleanup();
    });

    it('3. GET /memories (owner-only) and the text fallback never return invalidated rows', async () => {
      const own = await f.repo.list(f.seed.users.me, { includeContent: false, tenantId: f.seed.tenantId, limit: 100, offset: 0 });
      expect(f.labels(own)).not.toContain('pInval');
      expect(f.labels(own)).toEqual(expect.arrayContaining(['pOwn', 'pOwnDecision']));

      const text = await f.repo.list(f.seed.users.me, fallback());
      expect(f.labels(text)).not.toContain('pInval');
      expect(f.labels(text)).not.toContain('tMateInval');
    });

    it('3. an ARCHIVED row is excluded from the text fallback and from the owner-only list', async () => {
      expect(f.labels(await f.repo.list(f.seed.users.me, fallback()))).not.toContain('pArchived');
      const own = await f.repo.list(f.seed.users.me, { includeContent: false, tenantId: f.seed.tenantId, limit: 100, offset: 0 });
      expect(f.labels(own)).not.toContain('pArchived');
    });

    it('4. the sector filter is honoured on both lists', async () => {
      const own = await f.repo.list(f.seed.users.me, { includeContent: false, tenantId: f.seed.tenantId, limit: 100, offset: 0, sector: 'decisions' });
      expect(f.labels(own)).toEqual(['pOwnDecision']);

      const text = await f.repo.list(f.seed.users.me, fallback({ sector: 'decisions' }));
      expect(f.labels(text).sort()).toEqual(['pOwnDecision', 'tMate']);
      expect(await f.repo.countList(f.seed.users.me, fallback({ sector: 'decisions' }))).toBe(2);
    });

    it('5. a row of another tenant is never returned, even with the same user id and a visible team', async () => {
      const text = f.labels(await f.repo.list(f.seed.users.me, fallback()));
      expect(text).not.toContain('pOwnForeignTenant');
      expect(text).not.toContain('tMateForeignTenant');

      const vector = f.labels(
        await f.embeddings.searchMemoriesLight(scope.userId, queryLiteral, 100, 0, false, scope.teamIds, null, f.seed.tenantId),
      );
      const keyword = f.labels(
        await f.embeddings.searchMemoriesFts(scope.userId, 'zebra', 100, false, scope.teamIds, null, f.seed.tenantId),
      );
      for (const found of [vector, keyword]) {
        expect(found).not.toContain('pOwnForeignTenant');
        expect(found).not.toContain('tMateForeignTenant');
      }
    });

    it('6. the team union: a team row of a team the caller is in is returned, another team is not', async () => {
      const text = f.labels(await f.repo.list(f.seed.users.me, fallback()));
      expect(text).toContain('tMate');
      expect(text).not.toContain('tOtherTeam');
      expect(text).not.toContain('pMate');

      // scope=personal passes no teams: the team row disappears, personal stays.
      const personal = f.labels(await f.repo.list(f.seed.users.me, fallback({ teamIds: [], scope: 'personal' })));
      expect(personal).not.toContain('tMate');
      expect(personal).toContain('pOwn');

      // scope=team narrows in SQL.
      const team = f.labels(await f.repo.list(f.seed.users.me, fallback({ scope: 'team' })));
      expect(team.sort()).toEqual(['tMate', 'tMateTagged']);
    });

    it('4. the sector filter applies to the vector and FTS candidates', async () => {
      const vector = await f.embeddings.searchMemoriesLight(scope.userId, queryLiteral, 100, 0, false, scope.teamIds, 'decisions', f.seed.tenantId);
      const keyword = await f.embeddings.searchMemoriesFts(scope.userId, 'zebra', 100, false, scope.teamIds, 'decisions', f.seed.tenantId);
      expect(f.labels(vector).sort()).toEqual(['pOwnDecision', 'tMate']);
      expect(f.labels(keyword).sort()).toEqual(['pOwnDecision', 'tMate']);
    });

    it('6. the tag filter combined with the team union: the tagged row of my team is returned, the same tag in another team is not', async () => {
      const vector = await f.embeddings.searchMemoriesLight(scope.userId, queryLiteral, 100, 0, false, scope.teamIds, null, f.seed.tenantId, ['SHARED']);
      const keyword = await f.embeddings.searchMemoriesFts(scope.userId, 'zebra', 100, false, scope.teamIds, null, f.seed.tenantId, ['shared']);
      const text = await f.repo.list(scope.userId, fallback({ tags: ['shared'] }));
      for (const found of [vector, keyword, text]) {
        expect(f.labels(found)).toEqual(['tMateTagged']);
      }
    });

    it('the fallback tag filter is case-insensitive too', async () => {
      const text = f.labels(await f.repo.list(f.seed.users.me, fallback({ tags: ['ALPHA'] })));
      expect(text).toEqual(['pOwn']);
    });

    it('7. candidates, text fallback and list(include_team) equal the visibility policy (parity)', async () => {
      const rows = await f.ctx.prisma.memory.findMany({
        where: { user_id: { in: Object.values(f.seed.users) }, archived_at: null },
        select: { id: true, user_id: true, scope: true, team_id: true, tenant_id: true, invalidated_at: true },
      });
      const expected = f.labels(rows.filter((r) => policy.canRead(scope, r))).sort();
      expect(expected).toEqual(['pOwn', 'pOwnDecision', 'tMate', 'tMateTagged']);

      const vector = await f.embeddings.searchMemoriesLight(scope.userId, queryLiteral, 100, 0, false, scope.teamIds, null, f.seed.tenantId);
      const keyword = await f.embeddings.searchMemoriesFts(scope.userId, 'zebra', 100, false, scope.teamIds, null, f.seed.tenantId);
      const text = await f.repo.list(scope.userId, fallback());
      const listed = await f.repo.list(scope.userId, { ...fallback(), query: undefined, tagsIgnoreCase: false });

      expect(f.labels(vector).sort()).toEqual(expected);
      expect(f.labels(keyword).sort()).toEqual(expected);
      expect(f.labels(text).sort()).toEqual(expected);
      expect(f.labels(listed).sort()).toEqual(expected);
    });
  });
});
