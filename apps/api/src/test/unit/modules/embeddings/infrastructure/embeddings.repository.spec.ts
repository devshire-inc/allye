import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../../../../../database/prisma.service.js';
import {
  EmbeddingsRepository,
  EMBEDDING_DIMENSIONS,
  embeddedTextHash,
  vectorLiteral,
  MAX_VECTOR_TEXT_LENGTH,
  boundVector,
} from '../../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { measureScaling, recordMetric, recordScaling, timeMsAsync } from '../../../../test-metrics.js';
import { SearchableTable } from '../../../../../modules/embeddings/dto/search-similar.dto.js';

const TEST_USER_ID = 'test-user-id';
const TEST_TENANT_ID = 'test-tenant-id';
const TEST_MEMORY_ID = 'mem-001';
const AUTH_TEAMS = ['team-1', 'test-team-id'] as const;

/** A valid 768-dim query vector as the service formats it: `[x,y,...]`. */
const vecOf = (seed: number): number[] =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Number(((i + seed) / 1000).toFixed(3)));
const VEC = vecOf(1);
const VEC_TEXT = `[${VEC.join(',')}]`;

const createMockPrisma = () => ({
  memory: {
    findMany: jest.fn(),
  },
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
});

const TENANT = 'tenant-1';

describe('EmbeddingsRepository', () => {
  let repository: EmbeddingsRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

    // Suppress Logger output
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmbeddingsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<EmbeddingsRepository>(EmbeddingsRepository);
  });

  // ─── getMemoriesWithoutEmbedding() ─────────────────────────────────────

  describe('getMemoriesWithoutEmbedding() (ALY-36.11 correction)', () => {
    const textOf = (call = 0) => {
      const q = prisma.$queryRaw.mock.calls[call][0];
      return { text: (q.strings as string[]).join('?').replace(/\s+/g, ' '), values: q.values as unknown[] };
    };

    it('selects the actor\'s rows on embedding IS NULL, in a stable order, bounded by the limit', async () => {
      const memories = [{ id: 'mem-1', title: 'Memory 1', content: 'Content 1' }];
      prisma.$queryRaw.mockResolvedValue(memories);

      const result = await repository.getMemoriesWithoutEmbedding(TEST_USER_ID, TENANT);

      expect(result).toEqual(memories);
      const { text, values } = textOf();
      expect(text).toMatch(/WHERE user_id = \? AND tenant_id = \? AND embedding IS NULL/);
      expect(text).not.toMatch(/embedded_at/);
      expect(text).toMatch(/ORDER BY updated_at ASC, id ASC LIMIT \?/);
      expect(values).toEqual([TEST_USER_ID, TENANT, 100]);
    });

    it('should respect custom limit parameter', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.getMemoriesWithoutEmbedding(TEST_USER_ID, TENANT, 25);
      expect(textOf().values).toEqual([TEST_USER_ID, TENANT, 25]);
    });
  });

  // ─── updateMemoryEmbedding() ───────────────────────────────────────────

  describe('updateMemoryEmbedding() (ALY-36.11, AC-15/AC-16/AC-34)', () => {
    const ACTOR = 'actor-1';
    const vec = VEC;
    const sqlOf = (call = 0) => {
      const q = prisma.$executeRaw.mock.calls[call][0];
      return { text: (q.strings as string[]).join('?'), values: q.values as unknown[] };
    };

    it('carries user_id = actor and the content-hash guard, binds the vector (no inlined literal), returns the count', async () => {
      prisma.$executeRaw.mockResolvedValue(1);
      const hash = embeddedTextHash('T', 'body');

      const count = await repository.updateMemoryEmbedding(ACTOR, TENANT, TEST_MEMORY_ID, {
        embedding: vec,
        model: 'gemini-embedding-001',
        expectedContentHash: hash,
      });

      expect(count).toBe(1);
      const { text, values } = sqlOf();
      expect(text).toMatch(/user_id\s*=\s*\?/);
      expect(values).toEqual(expect.arrayContaining([ACTOR, TEST_MEMORY_ID, hash, vectorLiteral(vec)]));
      expect(text).not.toContain('0.001,0.002');
      expect(text).toMatch(/\?::vector/);
      expect(text).toMatch(/sha256/);
    });

    it('adds embedding IS NULL when onlyIfMissing (the repair form)', async () => {
      prisma.$executeRaw.mockResolvedValue(0);
      const count = await repository.updateMemoryEmbedding(ACTOR, TENANT, TEST_MEMORY_ID, {
        embedding: vec,
        model: 'm',
        expectedContentHash: 'h',
        onlyIfMissing: true,
      });
      expect(count).toBe(0);
      expect(sqlOf().text).toMatch(/embedding IS NULL/);
    });

    it('can guard on updated_at instead of the hash', async () => {
      prisma.$executeRaw.mockResolvedValue(1);
      await repository.updateMemoryEmbedding(ACTOR, TENANT, TEST_MEMORY_ID, {
        embedding: vec,
        model: 'm',
        expectedUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      expect(sqlOf().text).toMatch(/updated_at\s*=/);
      expect(sqlOf().values).toContain('2026-01-01T00:00:00.000Z');
    });

    it('refuses to run without any staleness guard', async () => {
      await expect(
        repository.updateMemoryEmbedding(ACTOR, TENANT, TEST_MEMORY_ID, { embedding: vec, model: 'm' }),
      ).rejects.toThrow(/guard/);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('refuses a wrong-length vector before SQL', async () => {
      await expect(
        repository.updateMemoryEmbedding(ACTOR, TENANT, TEST_MEMORY_ID, { embedding: [0.1, 0.2], model: 'm', expectedContentHash: 'h' }),
      ).rejects.toThrow(/768 dimensions/);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('refuses a non-finite vector', async () => {
      await expect(
        repository.updateMemoryEmbedding(ACTOR, TENANT, TEST_MEMORY_ID, {
          embedding: [...VEC.slice(1), Number.NaN],
          model: 'm',
          expectedContentHash: 'h',
        }),
      ).rejects.toThrow(/finite/);
    });

    it('runs on the given transaction client when one is passed', async () => {
      const tx = { $executeRaw: jest.fn().mockResolvedValue(1) };
      await repository.updateMemoryEmbedding(
        ACTOR, TENANT,
        TEST_MEMORY_ID,
        { embedding: vec, model: 'm', expectedContentHash: 'h' },
        tx as never,
      );
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });

  // ─── searchSimilarMemories() ───────────────────────────────────────────

  describe('searchSimilarMemories()', () => {
    const queryAsText = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      return sqlObj.sql ?? sqlObj.strings?.join('?') ?? String(sqlObj);
    };

    it('should call $queryRaw and return results', async () => {
      const mockResults = [
        { id: 'mem-1', table: 'memories', title: 'Test', content: 'body', similarity: 0.95 },
      ];
      prisma.$queryRaw.mockResolvedValue(mockResults);

      const result = await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS,
        VEC_TEXT,
        10,
        0.7,
      );

      expect(result).toEqual(mockResults);
      expect(prisma.$queryRaw).toHaveBeenCalled();
    });

    it('omits invalidated filter when includeInvalidated is true', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5, true);

      const raw = prisma.$queryRaw.mock.calls[0][0];
      expect(String(raw)).not.toContain('invalidated_at IS NULL');
    });

    it('includes invalidated filter by default when includeInvalidated is false', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5, false);

      expect(queryAsText()).toContain('invalidated_at IS NULL');
    });

    // ALY-36.7 / AC-11: candidates carry the real length next to the 500-char snippet.
    it('selects the real content length next to the LEFT(content, 500) snippet', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5);

      const text = queryAsText();
      expect(text).toContain('LEFT(content, 500)');
      expect(text).toContain('char_length(content) as content_length');
    });
  });

  // ─── searchSimilarInTeam() (TEMA-2073 relocation apply) ────────────────

  describe('searchSimilarInTeam()', () => {
    const queryAsText = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      return sqlObj.sql ?? sqlObj.strings?.join('?') ?? String(sqlObj);
    };

    it('returns results scoped to the destination team', async () => {
      const mockResults = [
        { id: 'team-mem-1', table: 'memories', title: 'Existing', content: 'body', similarity: 0.8 },
      ];
      prisma.$queryRaw.mockResolvedValue(mockResults);

      const result = await repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, 'team-1',
        VEC_TEXT,
        'mem-source',
        10,
        0.6,
      );

      expect(result).toEqual(mockResults);
      expect(queryAsText()).toContain("scope = 'team'");
    });

    it('excludes the relocated memory and never matches personal-scope rows', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, 'team-1', VEC_TEXT, 'mem-source', 10, 0.6);

      const text = queryAsText();
      expect(text).toContain('id != ');
      expect(text).not.toContain("scope = 'personal'");
    });

    it('selects the real content length next to the LEFT(content, 500) snippet (ALY-36.7 / AC-11)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, 'team-1', VEC_TEXT, 'mem-source', 10, 0.6);

      expect(queryAsText()).toContain('char_length(content) as content_length');
    });
  });

  describe('searchMemoriesLight()', () => {
    const queryAsText = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      return sqlObj.sql ?? sqlObj.strings?.join('?') ?? String(sqlObj);
    };

    it('calls $queryRaw with light projection', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 3, 0.4, true, undefined, undefined, TEST_TENANT_ID);

      expect(prisma.$queryRaw).toHaveBeenCalled();
    });

    it('skips invalidated clause when includeInvalidated is true', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 2, 0.5, true, undefined, undefined, TEST_TENANT_ID);

      const raw = prisma.$queryRaw.mock.calls[0][0];
      expect(String(raw)).not.toContain('invalidated_at IS NULL');
    });

    it('adds invalidated clause when includeInvalidated is false', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 2, 0.5, false, undefined, undefined, TEST_TENANT_ID);

      expect(queryAsText()).toContain('invalidated_at IS NULL');
    });
  });

  // ─── candidate SQL: one visibility rule + tag filter before LIMIT (ALY-36.17) ───

  describe('search candidate SQL (ALY-36.17, AC-25, AC-04)', () => {
    const TEAMS = ['team-a', 'team-b'];
    const flat = () => {
      const q = prisma.$queryRaw.mock.calls[0][0];
      return { text: String(q.sql).replace(/\s+/g, ' '), values: q.values as unknown[] };
    };

    const run = {
      light: (tags: readonly string[] = [], tenantId: string = TENANT, includeInvalidated = false) =>
        repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, includeInvalidated, TEAMS, null, tenantId, tags),
      fts: (tags: readonly string[] = [], tenantId: string = TENANT, includeInvalidated = false) =>
        repository.searchMemoriesFts(TEST_USER_ID, 'auth', 5, includeInvalidated, TEAMS, null, tenantId, tags),
    };

    describe.each(['light', 'fts'] as const)('%s', (kind) => {
      beforeEach(() => prisma.$queryRaw.mockResolvedValue([]));

      it('uses the shared visibility fragment: tenant clause, invalidated filter, bound caller and teams', async () => {
        await run[kind]();
        const { text, values } = flat();
        expect(text).toContain('FROM memories m');
        expect(text).toMatch(/\(\(\(m\.scope = 'personal' AND m\.user_id = \?\) OR \(m\.scope = 'team' AND m\.team_id IS NOT NULL AND m\.team_id = ANY\(\?::text\[\]\)\)\) AND m\.tenant_id = \? AND m\.invalidated_at IS NULL\)/);
        expect(values).toEqual(expect.arrayContaining([TEST_USER_ID, TEAMS, TENANT]));
        expect(text).toContain('m.archived_at IS NULL');
      });

      it('ALWAYS binds the tenant clause: tenantId is a required string, there is no tenant-less form', async () => {
        await run[kind]([], 'another-tenant');
        const { text, values } = flat();
        expect(text).toContain('m.tenant_id = ?');
        expect(values).toContain('another-tenant');
      });

      it('includeInvalidated drops the invalidated filter and nothing else of the fragment', async () => {
        await run[kind]([], TENANT, true);
        const { text } = flat();
        expect(text).not.toContain('invalidated_at IS NULL');
        expect(text).toContain('m.tenant_id = ?');
      });

      it('has no tag predicate without tags', async () => {
        await run[kind]([]);
        expect(flat().text).not.toContain('unnest');
      });

      it('applies the tag filter in the same statement, case-insensitive any-match, BEFORE the LIMIT', async () => {
        await run[kind](['React', 'x']);
        const { text, values } = flat();
        expect(text).toContain('EXISTS (SELECT 1 FROM unnest(m.tags) AS t(tag) WHERE lower(t.tag) IN (SELECT lower(w) FROM unnest(?');
        expect(text.indexOf('unnest(m.tags)')).toBeLessThan(text.indexOf('LIMIT'));
        expect(text.indexOf('unnest(m.tags)')).toBeLessThan(text.indexOf('ORDER BY'));
        expect(values).toContainEqual(['React', 'x']);
      });

      it('binds a tag with SQL metacharacters as a plain value, never in the statement text', async () => {
        const evil = "x') OR 1=1; DROP TABLE memories; --";
        await run[kind]([evil]);
        const { text, values } = flat();
        expect(text).not.toContain('DROP TABLE');
        expect(values).toContainEqual([evil]);
      });
    });
  });

  // ─── searchMemoriesFts() (TEMA-2095) ───────────────────────────────────

  describe('searchMemoriesFts()', () => {
    const TEST_TEAM_ID = 'test-team-id';

    const queryAsText = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      return sqlObj.sql ?? sqlObj.strings?.join('?') ?? String(sqlObj);
    };

    const queryValues = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      return sqlObj.values ?? [];
    };

    it('calls $queryRaw once and returns mapped rows', async () => {
      const mockRows = [
        {
          id: 'mem-1',
          title: 'Test',
          tags: [],
          priority_score: 0.5,
          similarity: 0.83,
          sector: 'knowledge',
          scope: 'personal',
          created_at: new Date(),
          updated_at: new Date(),
        },
      ];
      prisma.$queryRaw.mockResolvedValue(mockRows);

      const result = await repository.searchMemoriesFts(TEST_USER_ID, 'auth flow', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      expect(result).toEqual(mockRows);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('ranks via ts_rank_cd against plainto_tsquery on search_vector', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'auth flow', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      const sql = queryAsText();
      expect(sql).toContain('ts_rank_cd');
      expect(sql).toContain('plainto_tsquery');
      expect(sql).toContain('search_vector @@');
    });

    it('skips invalidated clause when includeInvalidated is true', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, true, undefined, undefined, TEST_TENANT_ID);

      expect(queryAsText()).not.toContain('invalidated_at IS NULL');
    });

    it('adds invalidated clause when includeInvalidated is false (default)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      expect(queryAsText()).toContain('invalidated_at IS NULL');
    });

    it('filters by the personal OR team-scope union', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, false, [TEST_TEAM_ID], undefined, TEST_TENANT_ID);

      const sql = queryAsText();
      expect(sql).toContain("scope = 'personal'");
      expect(sql).toContain("scope = 'team'");
      expect(sql).toContain('OR');
      expect(queryValues()).toContain(TEST_USER_ID);
      expect(queryValues()).toContainEqual([TEST_TEAM_ID]);
    });

    it('binds an empty team set (matches no team memory) when visibleTeamIds is omitted', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      // FTS binds the query first (ts_rank_cd in SELECT); userId then ids.
      const values = queryValues();
      expect(values[values.indexOf(TEST_USER_ID) + 1]).toEqual([]);
    });

    // ALY-24: visible team set bound as one array param (NFR-01/NFR-02)
    it('binds the visible team set as a single text[] parameter after userId', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, false, ['team-a', 'team-b'], 'decisions', TEST_TENANT_ID);

      expect(queryAsText()).toContain('team_id = ANY(');
      expect(queryAsText()).toContain('::text[]');
      expect(queryAsText()).not.toContain('team-a');
      const values = queryValues();
      const userIdx = values.indexOf(TEST_USER_ID);
      expect(userIdx).toBeGreaterThanOrEqual(0);
      expect(values[userIdx + 1]).toEqual(['team-a', 'team-b']);
      expect(values[userIdx + 2]).toBe(TEST_TENANT_ID);
      expect(values[userIdx + 3]).toBe('decisions');
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('binds the sector parameter when provided', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, false, [TEST_TEAM_ID], 'decisions', TEST_TENANT_ID);

      expect(queryAsText()).toContain('sector =');
      expect(queryValues()).toContain('decisions');
    });

    it('makes the sector clause a no-op (NULL binding) when sector is omitted', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, false, [TEST_TEAM_ID], undefined, TEST_TENANT_ID);

      expect(queryAsText()).toContain('IS NULL OR m.sector =');
      expect(queryValues()).toContain(null);
    });

    it('returns [] without calling $queryRaw when query is empty', async () => {
      const result = await repository.searchMemoriesFts(TEST_USER_ID, '', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      expect(result).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('returns [] without calling $queryRaw when query is whitespace-only', async () => {
      const result = await repository.searchMemoriesFts(TEST_USER_ID, '   ', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      expect(result).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('binds the limit parameter', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 7, undefined, undefined, undefined, TEST_TENANT_ID);

      expect(queryValues()).toContain(7);
    });

    it('excludes archived memories', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.searchMemoriesFts(TEST_USER_ID, 'query', 10, undefined, undefined, undefined, TEST_TENANT_ID);

      expect(queryAsText()).toContain('archived_at IS NULL');
    });
  });

  // ─── scope union + sector filter (TEMA-2011) ───────────────────────────

  describe('personal+team union and sector filter', () => {
    const TEST_TEAM_ID = 'test-team-id';

    const queryAsText = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      return sqlObj.sql ?? sqlObj.strings?.join('?') ?? String(sqlObj);
    };

    const queryValues = (callIndex = 0) => {
      const sqlObj = prisma.$queryRaw.mock.calls[callIndex][0];
      // The bound vector(s) are asserted in 'vector binding'; here only the filter values matter.
      return ((sqlObj.values ?? []) as unknown[]).filter((v) => v !== VEC_TEXT);
    };

    describe('searchSimilarMemories()', () => {
      beforeEach(() => {
        prisma.$queryRaw.mockResolvedValue([]);
      });

      it('filters by the personal OR team-scope union instead of raw user_id', async () => {
        await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS,
          VEC_TEXT,
          5,
          0.5,
          false,
          TEST_TEAM_ID,
        );

        const sql = queryAsText();
        expect(sql).toContain("scope = 'personal'");
        expect(sql).toContain("scope = 'team'");
        expect(sql).toContain('user_id =');
        expect(sql).toContain('team_id =');
        expect(sql).toContain('OR');
      });

      it('binds both userId and activeTeamId as parameters', async () => {
        await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS,
          VEC_TEXT,
          5,
          0.5,
          false,
          TEST_TEAM_ID,
        );

        expect(queryValues()).toContain(TEST_USER_ID);
        expect(queryValues()).toContainEqual([TEST_TEAM_ID]);
      });

      it('binds an empty team set for the team branch when activeTeamId is omitted', async () => {
        await expect(
          repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5),
        ).resolves.toEqual([]);

        expect(queryValues()).toContainEqual([]);
      });

      it('binds the sector parameter when provided', async () => {
        await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS,
          VEC_TEXT,
          5,
          0.5,
          false,
          TEST_TEAM_ID,
          'decisions',
        );

        expect(queryAsText()).toContain('sector =');
        expect(queryValues()).toContain('decisions');
      });

      it('makes the sector clause a no-op (NULL binding) when sector is omitted', async () => {
        await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS,
          VEC_TEXT,
          5,
          0.5,
          false,
          TEST_TEAM_ID,
        );

        expect(queryAsText()).toContain('IS NULL OR sector =');
        expect(queryValues()).toContain(null);
      });

      it('selects sector and scope columns', async () => {
        await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5);

        const sql = queryAsText();
        expect(sql).toContain('sector');
        expect(sql).toContain('scope');
      });
    });

    describe('searchMemoriesLight()', () => {
      beforeEach(() => {
        prisma.$queryRaw.mockResolvedValue([]);
      });

      it('filters by the personal OR team-scope union instead of raw user_id', async () => {
        await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, false, [TEST_TEAM_ID], undefined, TEST_TENANT_ID);

        const sql = queryAsText();
        expect(sql).toContain("scope = 'personal'");
        expect(sql).toContain("scope = 'team'");
        expect(sql).toContain('user_id =');
        expect(sql).toContain('team_id =');
        expect(sql).toContain('OR');
      });

      it('binds both userId and the visible team set as parameters', async () => {
        await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, false, [TEST_TEAM_ID], undefined, TEST_TENANT_ID);

        expect(queryValues()).toContain(TEST_USER_ID);
        expect(queryValues()).toContainEqual([TEST_TEAM_ID]);
      });

      it('binds an empty team set (matches no team memory) when visibleTeamIds is omitted', async () => {
        await expect(
          repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, undefined, undefined, undefined, TEST_TENANT_ID),
        ).resolves.toEqual([]);

        expect(queryValues()[1]).toEqual([]);
      });

      // ALY-24: visible team set bound as one array param (NFR-01/NFR-02)
      it('binds the visible team set as a single text[] parameter after userId', async () => {
        await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, false, ['team-a', 'team-b'], 'decisions', TEST_TENANT_ID);

        expect(queryAsText()).toContain('team_id = ANY(');
        expect(queryAsText()).toContain('::text[]');
        expect(queryAsText()).not.toContain('team-a');
        const values = queryValues();
        expect(values[0]).toBe(TEST_USER_ID);
        expect(values[1]).toEqual(['team-a', 'team-b']);
        expect(values[2]).toBe(TEST_TENANT_ID);
        expect(values[3]).toBe('decisions');
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      });

      it('binds the sector parameter when provided', async () => {
        await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, false, [TEST_TEAM_ID], 'decisions', TEST_TENANT_ID);

        expect(queryAsText()).toContain('sector =');
        expect(queryValues()).toContain('decisions');
      });

      it('makes the sector clause a no-op (NULL binding) when sector is omitted', async () => {
        await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, false, [TEST_TEAM_ID], undefined, TEST_TENANT_ID);

        expect(queryAsText()).toContain('IS NULL OR m.sector =');
        expect(queryValues()).toContain(null);
      });

      it('selects sector and scope columns', async () => {
        await repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, undefined, undefined, undefined, TEST_TENANT_ID);

        const sql = queryAsText();
        expect(sql).toContain('sector');
        expect(sql).toContain('scope');
      });
    });
  });

  describe('searchSimilar()', () => {
    it('sorts the memories rows by similarity and takes the top N', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        { id: 'm1', table: 'memories', title: 'M', content: '', similarity: 0.7 },
        { id: 'm2', table: 'memories', title: 'M2', content: '', similarity: 0.9 },
        { id: 'm3', table: 'memories', title: 'M3', content: '', similarity: 0.8 },
      ]);

      const sorted = await repository.searchSimilar(
        TEST_USER_ID,
        TEST_TENANT_ID,
        VEC_TEXT,
        [SearchableTable.MEMORIES],
        2,
        0.5,
      );

      expect(sorted).toHaveLength(2);
      expect(sorted[0].similarity).toBe(0.9);
      expect(sorted[1].similarity).toBe(0.8);
    });

    it('queries only memories when tables list is memories-only', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: 'm1', table: 'memories', title: 'M', content: '', similarity: 0.8 },
      ]);

      const rows = await repository.searchSimilar(
        TEST_USER_ID,
        TEST_TENANT_ID,
        VEC_TEXT,
        [SearchableTable.MEMORIES],
        5,
        0.5,
      );

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(rows).toHaveLength(1);
    });

    it('returns empty array when tables list is empty (no queries)', async () => {
      const rows = await repository.searchSimilar(
        TEST_USER_ID,
        TEST_TENANT_ID,
        VEC_TEXT,
        [],
        10,
        0.5,
      );

      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(rows).toEqual([]);
    });
  });

  // ─── AC-30: vectors are bound, never inlined ───────────────────────────

  describe('vector binding (ALY-36.22, AC-30)', () => {
    const norm = (q: { strings: string[]; values: unknown[] }) => ({
      text: q.strings.join('?').replace(/\s+/g, ' '),
      values: q.values,
    });
    const TEAMS = ['team-1'];
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['searchSimilarMemories', () => repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5)],
      ['searchSimilarInTeam', () => repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, 'team-1', VEC_TEXT, 'mem-x', 5, 0.5)],
      ['searchMemoriesLight', () => repository.searchMemoriesLight(TEST_USER_ID, VEC_TEXT, 5, 0.5, false, TEAMS, null, TEST_TENANT_ID, ['a'])],
    ];

    it.each(calls)('%s binds the vector as a value with a ::vector cast and no digits in the text', async (_name, run) => {
      prisma.$queryRaw.mockResolvedValue([]);
      await run();
      const { text, values } = norm(prisma.$queryRaw.mock.calls[0][0]);
      expect(text).toMatch(/\?::vector/);
      expect(text).not.toMatch(/'\[/);
      expect(text).not.toMatch(/0\.00\d/);
      expect(values.filter((v) => v === VEC_TEXT).length).toBeGreaterThanOrEqual(1);
    });

    it.each(calls)('%s: every vector use is its own placeholder (no literal in the statement)', async (_name, run) => {
      prisma.$queryRaw.mockResolvedValue([]);
      await run();
      const { text, values } = norm(prisma.$queryRaw.mock.calls[0][0]);
      const casts = (text.match(/\?::vector/g) ?? []).length;
      expect(values.filter((v) => v === VEC_TEXT)).toHaveLength(casts);
    });

    const bad: Array<[string, string]> = [
      ['wrong length', '[0.1,0.2]'],
      ['empty', '[]'],
      ['injection', `[${VEC.join(',')}]'::vector); DROP TABLE memories; --`],
      ['non numeric element', `[${VEC.slice(1).join(',')},abc]`],
      ['NaN element', `[${VEC.slice(1).join(',')},NaN]`],
      ['quote element', `[${VEC.slice(1).join(',')},1'']`],
      ['no brackets', VEC.join(',')],
    ];
    it.each(bad)('rejects %s before any SQL runs', async (_label, text) => {
      await expect(repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, text, 5, 0.5)).rejects.toThrow();
      await expect(repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, 't', text, 'm', 5, 0.5)).rejects.toThrow();
      await expect(
        repository.searchMemoriesLight(TEST_USER_ID, text, 5, 0.5, false, [], null, TEST_TENANT_ID),
      ).rejects.toThrow();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('accepts scientific notation and negative numbers the embedder can emit', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      const text = `[${[-1.5e-7, ...VEC.slice(1)].join(',')}]`;
      await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, text, 5, 0.5);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('vectorLiteral rejects a wrong dimension with a clear error', () => {
      expect(() => vectorLiteral(VEC.slice(0, 767), EMBEDDING_DIMENSIONS)).toThrow(/768 dimensions, got 767/);
      expect(() => vectorLiteral([...VEC, 1], EMBEDDING_DIMENSIONS)).toThrow(/768 dimensions, got 769/);
      expect(vectorLiteral(VEC, EMBEDDING_DIMENSIONS)).toBe(VEC_TEXT);
      expect(vectorLiteral([1, 2])).toBe('[1,2]'); // length is only enforced when a dimension is passed
    });

    it('rejects values outside the float4 range with a fixed message', () => {
      expect(() => vectorLiteral([...VEC.slice(1), 3.5e38], EMBEDDING_DIMENSIONS)).toThrow('embedding values must be within float4 range');
      expect(() => vectorLiteral([...VEC.slice(1), -3.5e38], EMBEDDING_DIMENSIONS)).toThrow('embedding values must be within float4 range');
      expect(vectorLiteral([...VEC.slice(1), 3.4028235e38], EMBEDDING_DIMENSIONS)).toContain('3.4028235e+38');
    });

    it('rejects over-long vector text before parsing, and a long digit run in linear time (CPU-time ratio)', async () => {
      const tooLong = `[${'1,'.repeat(MAX_VECTOR_TEXT_LENGTH)}1]`;
      await expect(repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, tooLong, 5, 0.5)).rejects.toThrow('embedding vector text is too long');
      const digitRun = (n: number) => `[${'1'.repeat(n)}x]`; // a digit run ending in an invalid char
      const digits = digitRun(MAX_VECTOR_TEXT_LENGTH - 10); // 100 KB
      expect(digits.length).toBeLessThanOrEqual(MAX_VECTOR_TEXT_LENGTH);
      const { ms } = await timeMsAsync(() =>
        expect(repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, digits, 5, 0.5)).rejects.toThrow(/must contain only finite numbers/),
      );
      recordMetric('embeddings.repository.search.100kb-digit-run', ms, 'ms', { context: { chars: digits.length } });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      // 8x the digit run: linear about 8x, a backtracking numeric pattern (quadratic) about 64x
      const eighth = digitRun(Math.floor((MAX_VECTOR_TEXT_LENGTH - 10) / 8));
      expect(() => boundVector(eighth)).toThrow(/must contain only finite numbers/);
      const rejected = (text: string) => () => {
        try {
          boundVector(text);
        } catch {
          // rejected, as asserted above
        }
      };
      const scaling = measureScaling(rejected(eighth), rejected(digits), { maxRatio: 32 });
      recordScaling('embeddings.repository.bound-vector.digit-run-8x', scaling, { chars: digits.length });
      expect(scaling.ratio).toBeLessThan(32);
    });

    it('the ids and tags of a search stay plain bound values', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      const hostile = `x'; DROP TABLE memories; --`;
      await repository.searchSimilarInTeam(TEST_TENANT_ID, [hostile], hostile, VEC_TEXT, hostile, 5, 0.5);
      const { text, values } = norm(prisma.$queryRaw.mock.calls[0][0]);
      expect(text).not.toContain('DROP');
      expect(values.filter((v) => v === hostile)).toHaveLength(2);
    });
  });

  // ─── ALY-223.2: tenant + authorized-team filters (BR-02, D-02, AC-03) ──

  describe('tenant and authorized-team filters (ALY-223.2, AC-03)', () => {
    const FOREIGN_TEAM = 'foreign-team';
    const textOf = () => {
      const q = prisma.$queryRaw.mock.calls[0][0];
      return {
        text: (q.strings as string[]).join('?').replace(/\s+/g, ' '),
        values: q.values as unknown[],
      };
    };
    beforeEach(() => {
      prisma.$queryRaw.mockResolvedValue([]);
    });

    it('searchSimilarMemories filters tenant_id and binds the tenant', async () => {
      await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5, false, 'team-1');
      const { text, values } = textOf();
      expect(text).toContain('tenant_id = ?');
      expect(values).toContain(TEST_TENANT_ID);
      expect(text).toContain('team_id = ANY(');
      expect(values).toContainEqual(['team-1']);
    });

    it('searchSimilarMemories drops a foreign activeTeamId: the team set is empty and the id is never bound', async () => {
      await repository.searchSimilarMemories(TEST_USER_ID, TEST_TENANT_ID, AUTH_TEAMS, VEC_TEXT, 5, 0.5, false, FOREIGN_TEAM);
      const { values } = textOf();
      expect(values).toContainEqual([]);
      expect(values).not.toContain(FOREIGN_TEAM);
      expect(JSON.stringify(values)).not.toContain(FOREIGN_TEAM);
    });

    it('searchSimilarMemories refuses an empty tenant instead of searching unscoped', async () => {
      await expect(
        repository.searchSimilarMemories(TEST_USER_ID, '', AUTH_TEAMS, VEC_TEXT, 5, 0.5),
      ).rejects.toThrow('tenantId is required');
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('searchSimilarInTeam filters the tenant, the team, and ANY(authorized teams) in SQL', async () => {
      await repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, 'team-1', VEC_TEXT, 'mem-x', 5, 0.5);
      const { text, values } = textOf();
      expect(text).toContain('tenant_id = ?');
      expect(text).toContain('team_id = ANY(');
      expect(values).toContain(TEST_TENANT_ID);
      expect(values).toContainEqual([...AUTH_TEAMS]);
      expect(values).toContain('team-1');
    });

    it('searchSimilarInTeam with a team outside the authorized list returns no rows, enforced by the repository', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: 'leak', table: 'memories', title: 't', content: 'c', similarity: 1 }]);
      const rows = await repository.searchSimilarInTeam(TEST_TENANT_ID, AUTH_TEAMS, FOREIGN_TEAM, VEC_TEXT, 'mem-x', 5, 0.5);
      expect(rows).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('searchSimilarInTeam refuses an empty tenant', async () => {
      await expect(
        repository.searchSimilarInTeam('', AUTH_TEAMS, 'team-1', VEC_TEXT, 'mem-x', 5, 0.5),
      ).rejects.toThrow('tenantId is required');
    });

    it('searchSimilar forwards the tenant and the authorized teams to the memories search', async () => {
      await repository.searchSimilar(TEST_USER_ID, TEST_TENANT_ID, VEC_TEXT, [SearchableTable.MEMORIES], 5, 0.5, undefined, AUTH_TEAMS);
      const { values } = textOf();
      expect(values).toContain(TEST_TENANT_ID);
    });
  });
});
