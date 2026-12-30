import { TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import {
  EMBEDDING_DIMENSIONS,
  EmbeddingsRepository,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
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
 * ALY-36.22 (AC-30): vectors, ids and tags reach Postgres as bound parameters. CI-only (skips
 * without OAUTH_DATABASE_URL). Rows are e0 + 0.02*i*e1 in a 768-dim space and the query is e0, so
 * the nearest-neighbour order is the cosine order computed here in JS, independent of the SQL.
 */
describeMemoryDb('parameter binding in the memories and embeddings repositories (real DB)', () => {
  jest.setTimeout(60_000);

  const rowVector = (i: number): number[] => {
    const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    v[0] = 1;
    v[1] = 0.02 * i;
    return v;
  };
  const cosine = (a: number[], b: number[]): number => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  };
  const literal = (v: number[]) => `[${v.join(',')}]`;
  // Insertion order is shuffled on purpose: ranks, not insertion order, decide the result.
  const RANKS = [3, 0, 4, 1, 2];
  const queryVector = rowVector(0);
  const expectedLabels = [...RANKS].sort((a, b) => cosine(queryVector, rowVector(b)) - cosine(queryVector, rowVector(a))).map((r) => `r${r}`);

  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let embeddings: EmbeddingsRepository;
  const ids: Record<string, string> = {};
  // A team row of the same tenant in a team the caller does not belong to (ALY-223.2).
  let unauthorizedTeamRowId: string;
  const labelsOf = (rows: Array<{ id: string }>) => {
    const byId = new Map(Object.entries(ids).map(([label, id]) => [id, label]));
    return rows.map((r) => byId.get(r.id) ?? r.id);
  };
  const memoryCount = () => ctx.prisma.memory.count({ where: { tenant_id: seed.tenantId } });

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['me'],
      teams: ['t1', 't2'],
      memberships: [{ user: 'me', team: 't1', role: TeamRole.member }],
    });
    embeddings = new EmbeddingsRepository(ctx.prisma as unknown as PrismaService);
    for (const rank of RANKS) {
      const label = `r${rank}`;
      // personal rows (own search) and team rows (searchSimilarInTeam) share the rank order
      ids[label] = await insertMemoryRow(ctx, {
        user_id: seed.users.me,
        title: label,
        content: `zebra ${label}`,
        embedding: rowVector(rank),
      });
      await setSearchVector(ctx, ids[label]);
      ids[`t${rank}`] = await insertMemoryRow(ctx, {
        user_id: seed.users.me,
        title: `t${rank}`,
        content: `team zebra ${rank}`,
        scope: 'team',
        team_id: seed.teams.t1,
        embedding: rowVector(rank),
      });
      await setSearchVector(ctx, ids[`t${rank}`]);
    }
    unauthorizedTeamRowId = await insertMemoryRow(ctx, {
      user_id: seed.users.me,
      title: 'unauthorized-team',
      content: 'team zebra elsewhere',
      scope: 'team',
      team_id: seed.teams.t2,
      embedding: rowVector(0),
    });
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  // the injected tail either breaks the "[...]" shape or the numeric tokens; both stop before SQL
  const HOSTILE_VECTOR_REJECTED = /must be a string like|must contain only finite numbers/;

  const HOSTILE = [
    "x'; DROP TABLE memories; --",
    "' OR '1'='1",
    '"; DELETE FROM memories; --',
    'ünïcødé 日本語 🙂',
    '\\',
    '$1',
    'a'.repeat(5000),
  ];

  describe('1. hostile ids, tags and queries are plain values', () => {
    it('a vector search with a hostile id list and tags leaves the table intact and returns nothing foreign', async () => {
      const before = await memoryCount();
      for (const hostile of HOSTILE) {
        const light = await embeddings.searchMemoriesLight(
          seed.users.me, literal(queryVector), 10, 0.1, false, [hostile], null, seed.tenantId, [hostile],
        );
        expect(light).toEqual([]);
        const fts = await embeddings.searchMemoriesFts(
          seed.users.me, hostile, 10, false, [hostile], null, seed.tenantId, [hostile],
        );
        expect(fts).toEqual([]);
        expect(await embeddings.searchSimilarInTeam(seed.tenantId, [hostile], hostile, literal(queryVector), hostile, 10, 0.1)).toEqual([]);
        expect(
          await embeddings.searchSimilarMemories(hostile, seed.tenantId, [hostile], literal(queryVector), 10, 0.1, false, hostile, hostile),
        ).toEqual([]);
      }
      expect(await memoryCount()).toBe(before);
      expect(before).toBe(RANKS.length * 2 + 1);
    });

    it('a hostile vector TEXT is rejected before any SQL and the table is intact', async () => {
      const before = await memoryCount();
      const evil = `${literal(queryVector)}'::vector); DROP TABLE memories; --`;
      await expect(
        embeddings.searchMemoriesLight(seed.users.me, evil, 10, 0.1, false, [], null, seed.tenantId),
      ).rejects.toThrow(HOSTILE_VECTOR_REJECTED);
      await expect(embeddings.searchSimilarMemories(seed.users.me, seed.tenantId, [], evil, 10, 0.1)).rejects.toThrow(HOSTILE_VECTOR_REJECTED);
      expect(await memoryCount()).toBe(before);
    });
  });

  describe('2. the bound vector round-trips: nearest-neighbour order equals the JS cosine order', () => {
    it('searchMemoriesLight', async () => {
      const rows = await embeddings.searchMemoriesLight(
        seed.users.me, literal(queryVector), 10, 0.1, false, [], null, seed.tenantId,
      );
      expect(labelsOf(rows).filter((l) => l.startsWith('r'))).toEqual(expectedLabels);
      for (const row of rows) {
        const rank = Number(labelsOf([row])[0].slice(1));
        expect(row.similarity).toBeCloseTo(cosine(queryVector, rowVector(rank)), 5);
      }
    });

    it('searchSimilarMemories (personal + active team)', async () => {
      const rows = await embeddings.searchSimilarMemories(
        seed.users.me, seed.tenantId, [seed.teams.t1], literal(queryVector), 10, 0.1, false, seed.teams.t1,
      );
      expect(labelsOf(rows).filter((l) => l.startsWith('r'))).toEqual(expectedLabels);
    });

    it('searchSimilarInTeam', async () => {
      const rows = await embeddings.searchSimilarInTeam(seed.tenantId, [seed.teams.t1], seed.teams.t1, literal(queryVector), ids.t999 ?? 'none', 10, 0.1);
      expect(labelsOf(rows)).toEqual(expectedLabels.map((l) => `t${l.slice(1)}`));
    });

    it('searchMemoriesFts (hybrid text stream, hostile-safe query) returns the keyword matches', async () => {
      const rows = await embeddings.searchMemoriesFts(
        seed.users.me, 'zebra', 10, false, [seed.teams.t1], null, seed.tenantId,
      );
      expect(labelsOf(rows).sort()).toEqual(Object.keys(ids).sort());
    });
  });

  describe('3. a vector of the wrong length is rejected before SQL', () => {
    it.each([
      ['too short', literal(queryVector.slice(0, 767)), /must have 768 dimensions, got 767/],
      ['too long', literal([...queryVector, 1]), /must have 768 dimensions, got 769/],
      ['empty', '[]', /must contain only finite numbers/],
    ])('%s', async (_label, text, message) => {
      await expect(
        embeddings.searchMemoriesLight(seed.users.me, text, 10, 0.1, false, [], null, seed.tenantId),
      ).rejects.toThrow(message);
      await expect(embeddings.searchSimilarInTeam(seed.tenantId, [seed.teams.t1], seed.teams.t1, text, 'x', 10, 0.1)).rejects.toThrow(message);
    });

    it('updateMemoryEmbedding refuses a wrong-length array', async () => {
      await expect(
        embeddings.updateMemoryEmbedding(seed.users.me, ctx.tenantId, ids.r0, { embedding: queryVector.slice(0, 767), model: 'm', expectedContentHash: 'h' }),
      ).rejects.toThrow(/must have 768 dimensions, got 767/);
      await expect(
        embeddings.updateMemoryEmbedding(seed.users.me, ctx.tenantId, ids.r0, { embedding: [...queryVector, 1], model: 'm', expectedContentHash: 'h' }),
      ).rejects.toThrow(/must have 768 dimensions, got 769/);
      await expect(
        embeddings.updateMemoryEmbedding(seed.users.me, ctx.tenantId, ids.r0, { embedding: [], model: 'm', expectedContentHash: 'h' }),
      ).rejects.toThrow(/non-empty array of finite numbers/);
    });
  });

  describe('4. updateMemoryEmbedding still writes a 768-dim vector', () => {
    it('stores the bound vector for the author with a matching content hash', async () => {
      const id = ids.r1;
      const written = rowVector(7);
      const count = await embeddings.updateMemoryEmbedding(seed.users.me, ctx.tenantId, id, {
        embedding: written,
        model: 'gemini-embedding-001',
        expectedContentHash: embeddedTextHash('r1', 'zebra r1'),
      });
      expect(count).toBe(1);
      const [row] = await ctx.prisma.$queryRaw<Array<{ embedding: string; dims: number }>>`
        SELECT embedding::text AS embedding, vector_dims(embedding) AS dims FROM memories WHERE id = ${id}
      `;
      expect(Number(row.dims)).toBe(EMBEDDING_DIMENSIONS);
      expect(row.embedding).toBe(literal(written));
    });
  });

  describe('ALY-223.2: tenant and authorized-team filters (BR-02, AC-03)', () => {
    const FOREIGN_TENANT = '00000000-0000-4000-8000-000000000223';
    const q = () => literal(queryVector);

    it('searchSimilarMemories never returns rows of another tenant', async () => {
      const rows = await embeddings.searchSimilarMemories(
        seed.users.me, FOREIGN_TENANT, [seed.teams.t1], q(), 20, 0.1, false, seed.teams.t1,
      );
      expect(rows).toEqual([]);
    });

    it('searchSimilarMemories ignores an unauthorized active team even when its rows exist in the tenant', async () => {
      const rows = await embeddings.searchSimilarMemories(
        seed.users.me, seed.tenantId, [seed.teams.t1], q(), 20, 0.1, false, seed.teams.t2,
      );
      expect(rows.map((r) => r.id)).not.toContain(unauthorizedTeamRowId);
      expect(rows.every((r) => r.scope === 'personal')).toBe(true);
    });

    it('searchSimilarMemories returns the team rows once the team is authorized', async () => {
      const rows = await embeddings.searchSimilarMemories(
        seed.users.me, seed.tenantId, [seed.teams.t1, seed.teams.t2], q(), 20, 0.1, false, seed.teams.t2,
      );
      expect(rows.map((r) => r.id)).toContain(unauthorizedTeamRowId);
    });

    it('searchSimilarInTeam returns nothing for a team outside the authorized list or a foreign tenant', async () => {
      expect(
        await embeddings.searchSimilarInTeam(seed.tenantId, [seed.teams.t1], seed.teams.t2, q(), 'none', 20, 0.1),
      ).toEqual([]);
      expect(
        await embeddings.searchSimilarInTeam(FOREIGN_TENANT, [seed.teams.t1], seed.teams.t1, q(), 'none', 20, 0.1),
      ).toEqual([]);
    });
  });
});
