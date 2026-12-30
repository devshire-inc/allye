import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../database/prisma.service.js';
import {
  MemoriesRepository,
  MemoryListOptions,
  TAG_NAMES_LIMIT,
} from '../../../../../modules/memories/infrastructure/memories.repository.js';
import { CreateMemoryDto, UpdateMemoryDto } from '../../../../../modules/memories/dto/create-memory.dto.js';
import { embeddedTextHash } from '../../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { TEST_TENANT_ID, TEST_USER_ID } from '../../../../factories.js';

const TEST_MEMORY_ID = 'test-memory-id';

// Embeddings are 768-dim (ALY-36.22): the repository rejects any other length.
const VEC_A = Array.from({ length: 768 }, (_, i) => (i + 1) / 1000);
const VEC_B = Array.from({ length: 768 }, (_, i) => (768 - i) / 1000);
const TEXT_A = `[${VEC_A.join(',')}]`;
const TEXT_B = `[${VEC_B.join(',')}]`;

const createMockPrisma = () => ({
  memory: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    delete: jest.fn(),
    count: jest.fn(),
  },
  memoryRelation: {
    count: jest.fn(),
  },
  tenantUser: {
    findFirst: jest.fn(),
  },
  $transaction: jest.fn(),
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
});

const baseListOptions: MemoryListOptions = {
  includeContent: false,
  limit: 20,
  offset: 0,
  tenantId: TEST_TENANT_ID,
};

const baseListSelect = {
  id: true,
  user_id: true,
  title: true,
  tags: true,
  priority_score: true,
  access_count: true,
  last_accessed: true,
  created_at: true,
  updated_at: true,
};

const baseGetSelect = {
  id: true,
  user_id: true,
  title: true,
  tags: true,
  priority_score: true,
  access_count: true,
  last_accessed: true,
  created_at: true,
  updated_at: true,
};

describe('MemoriesRepository', () => {
  let repository: MemoriesRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    // Interactive transactions run their callback against the same mocks (countList, getStats).
    prisma.$transaction.mockImplementation(async (cb: any) =>
      typeof cb === 'function'
        ? cb({ $executeRaw: prisma.$executeRaw, $queryRaw: prisma.$queryRaw, memory: prisma.memory })
        : cb,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemoriesRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<MemoriesRepository>(MemoriesRepository);
  });

  // ==================== list() ====================
  describe('list()', () => {
    it('should query with archived_at = null filter', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, baseListOptions);

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            user_id: TEST_USER_ID,
            tenant_id: TEST_TENANT_ID,
            archived_at: null,
          }),
        }),
      );
    });

    it('should include content in select when includeContent is true', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, includeContent: true });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            ...baseListSelect,
            content: true,
          }),
        }),
      );
    });

    it('should apply tag filter with hasSome', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, {
        ...baseListOptions,
        tags: ['architecture', 'backend'],
      });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tags: { hasSome: ['architecture', 'backend'] },
          }),
        }),
      );
    });

    it('should apply search query with OR on title/content', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, {
        ...baseListOptions,
        query: 'auth flow',
      });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { title: { contains: 'auth flow', mode: 'insensitive' } },
              { content: { contains: 'auth flow', mode: 'insensitive' } },
            ],
          }),
        }),
      );
    });

    it('should not add OR filter when query trims to empty', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, {
        ...baseListOptions,
        query: '   ',
      });

      const call = prisma.memory.findMany.mock.calls[0][0];
      expect(call.where.OR).toBeUndefined();
    });

    it('should apply priorityGte filter', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, {
        ...baseListOptions,
        priorityGte: 0.7,
      });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            priority_score: { gte: 0.7 },
          }),
        }),
      );
    });

    it('should respect limit and offset', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, limit: 5, offset: 10 });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 5,
          skip: 10,
        }),
      );
    });

    it('should order by updated_at when sort is updatedAt', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, sort: 'updatedAt' });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        }),
      );
    });

    it('should order by created_at when sort is createdAt', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, sort: 'createdAt' });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
        }),
      );
    });

    it('orphansOnly runs one raw query using the shared visibility fragment for peers (AC-31)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, {
        ...baseListOptions,
        orphansOnly: true,
        tenantId: 'ten-1',
        teamIds: ['team-1'],
      });

      expect(prisma.memory.findMany).not.toHaveBeenCalled();
      const q = prisma.$queryRaw.mock.calls[0][0];
      expect(q.sql).toContain('m.user_id =');
      expect(q.sql).toContain('m.invalidated_at IS NULL');
      expect(q.sql).toContain('NOT EXISTS');
      expect(q.sql).toContain('memory_relations');
      expect(q.sql).toContain("peer.scope = 'team'");
      expect(q.sql).toContain('peer.tenant_id =');
      // a teammate's archived row is not a peer; the caller's own is
      expect(q.sql.match(/peer\.archived_at IS NULL OR peer\.user_id =/g)).toHaveLength(2);
      expect(q.values).toEqual(
        expect.arrayContaining([TEST_USER_ID, ['team-1'], 'ten-1']),
      );
    });

    it('combines tag filter, text query, and orphan constraints on the raw path', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, {
        ...baseListOptions,
        tags: ['x'],
        query: 'needle',
        orphansOnly: true,
      });

      const q = prisma.$queryRaw.mock.calls[0][0];
      expect(q.sql).toContain('m.tags &&');
      expect(q.sql).toContain('ILIKE');
      expect(q.sql).toContain('NOT EXISTS');
      expect(q.values).toEqual(expect.arrayContaining([['x'], '%needle%']));
    });

    describe('includeTeam (AC-06)', () => {
      const teamOpts = {
        ...baseListOptions,
        includeTeam: true,
        tenantId: 'ten-1',
        teamIds: ['team-1', 'team-2'],
      };

      it('uses the shared fragment ALONE: no own-rows alternative (author who left a team loses the rows)', async () => {
        prisma.$queryRaw.mockResolvedValue([]);

        await repository.list(TEST_USER_ID, teamOpts);

        const where = String(prisma.$queryRaw.mock.calls[0][0].sql)
          .replace(/\s+/g, ' ')
          .split('WHERE ')[1]
          .split(' ORDER BY')[0];
        expect(where.startsWith("(((m.scope = 'personal' AND m.user_id = ?)")).toBe(true);
        expect(where).not.toMatch(/m\.user_id = \? OR/);
      });

      it('list, countList and the orphan list share the same WHERE', async () => {
        prisma.$queryRaw.mockResolvedValue([{ total: 0n }]);
        const whereOf = (sql: any, tail: RegExp) =>
          String(sql.sql).replace(/\s+/g, ' ').split('WHERE ')[1].split(tail)[0];

        await repository.list(TEST_USER_ID, { ...teamOpts, orphansOnly: true });
        await repository.countList(TEST_USER_ID, { ...teamOpts, orphansOnly: true });

        const listWhere = whereOf(prisma.$queryRaw.mock.calls[0][0], / ORDER BY/);
        const countWhere = whereOf(prisma.$queryRaw.mock.calls[1][0], /$^/);
        expect(listWhere).toBe(countWhere);
        expect(listWhere).toContain('NOT EXISTS');
        expect(listWhere).not.toMatch(/m\.user_id = \? OR/);
      });

      it('selects visible rows through the shared fragment, in one raw query', async () => {
        prisma.$queryRaw.mockResolvedValue([{ id: 'a' }]);

        const rows = await repository.list(TEST_USER_ID, teamOpts);

        expect(rows).toEqual([{ id: 'a' }]);
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
        const q = prisma.$queryRaw.mock.calls[0][0];
        expect(q.sql).toContain('m.user_id =');
        expect(q.sql).toContain("m.scope = 'team'");
        expect(q.sql).toContain('m.tenant_id =');
        expect(q.sql).toContain('m.archived_at IS NULL');
        expect(q.values).toEqual(
          expect.arrayContaining([TEST_USER_ID, ['team-1', 'team-2'], 'ten-1']),
        );
        expect(q.sql).not.toContain('team-1');
      });

      it('ends every ordering with an id tiebreak and binds limit/offset', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        for (const sort of [undefined, 'updatedAt', 'createdAt', 'priority'] as const) {
          prisma.$queryRaw.mockClear();
          await repository.list(TEST_USER_ID, { ...teamOpts, sort, limit: 7, offset: 3 });
          const q = prisma.$queryRaw.mock.calls[0][0];
          expect(q.text.replace(/\s+/g, ' ')).toMatch(/ORDER BY .*m\.id ASC LIMIT \$\d+ OFFSET \$\d+/);
          expect(q.values.slice(-2)).toEqual([7, 3]);
        }
      });

      it('an empty team set binds an empty array and never matches team_id IS NULL', async () => {
        prisma.$queryRaw.mockResolvedValue([]);

        await repository.list(TEST_USER_ID, { ...teamOpts, teamIds: [] });

        const q = prisma.$queryRaw.mock.calls[0][0];
        expect(q.values).toContainEqual([]);
        expect(q.sql).not.toMatch(/team_id\s+IS\s+NULL/i);
      });

      it('countList counts with the same predicate and filters, ignoring limit/offset', async () => {
        prisma.$queryRaw.mockResolvedValue([{ total: 42n }]);

        const total = await repository.countList(TEST_USER_ID, {
          ...teamOpts,
          tags: ['x'],
        });

        expect(total).toBe(42);
        const q = prisma.$queryRaw.mock.calls[0][0];
        expect(q.sql).toContain('COUNT(*)');
        expect(q.sql).toContain("m.scope = 'team'");
        expect(q.sql).toContain('m.tags &&');
        expect(q.sql).not.toContain('LIMIT');
        expect(q.sql).not.toContain('ORDER BY');
      });
    });

    it('the Prisma path honours order and always ends with the id ascending tie-break', () => {
      prisma.memory.findMany.mockResolvedValue([]);
      const cases = [
        ['updatedAt', 'asc', [{ updated_at: 'asc' }, { id: 'asc' }]],
        ['createdAt', 'asc', [{ created_at: 'asc' }, { id: 'asc' }]],
        ['priority', 'asc', [{ priority_score: 'asc' }, { last_accessed: 'asc' }, { id: 'asc' }]],
        ['priority', 'desc', [{ priority_score: 'desc' }, { last_accessed: 'desc' }, { id: 'asc' }]],
      ] as const;
      for (const [sort, order, expected] of cases) {
        prisma.memory.findMany.mockClear();
        repository.list(TEST_USER_ID, { ...baseListOptions, sort, order });
        expect(prisma.memory.findMany.mock.calls[0][0].orderBy).toEqual(expected);
      }
    });

    describe('scope / sectors / order on the raw path (ALY-126)', () => {
      const rawSql = (i = 0) => String(prisma.$queryRaw.mock.calls[i][0].sql).replace(/\s+/g, ' ');

      it('scope alone or sectors alone leave the Prisma path and stay owner-only', async () => {
        prisma.$queryRaw.mockResolvedValue([]);

        await repository.list(TEST_USER_ID, { ...baseListOptions, scope: 'personal' });
        await repository.list(TEST_USER_ID, { ...baseListOptions, sectors: ['decisions'] });

        expect(prisma.memory.findMany).not.toHaveBeenCalled();
        expect(rawSql(0)).toContain('m.user_id = ? AND m.tenant_id = ? AND m.invalidated_at IS NULL');
        expect(rawSql(0)).toContain('m.scope = ?');
        expect(rawSql(1)).toContain('m.sector = ANY(?::text[])');
        expect(prisma.$queryRaw.mock.calls[1][0].values).toContainEqual(['decisions']);
      });

      it('an empty sectors list is not a filter (Prisma path)', () => {
        prisma.memory.findMany.mockResolvedValue([]);
        repository.list(TEST_USER_ID, { ...baseListOptions, sectors: [] });
        expect(prisma.memory.findMany).toHaveBeenCalled();
      });

      it('sectors are ANDed with sector and bound, never interpolated', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        const evil = "x'; DROP TABLE memories;--";

        await repository.list(TEST_USER_ID, {
          ...baseListOptions,
          includeTeam: true,
          tenantId: 'ten-1',
          teamIds: ['team-1'],
          sector: 'plans',
          sectors: ['decisions', evil],
        });

        const sql = rawSql();
        expect(sql).toContain('m.sector = ? AND m.sector = ANY(?::text[])');
        expect(sql).not.toContain('DROP TABLE');
        expect(prisma.$queryRaw.mock.calls[0][0].values).toEqual(
          expect.arrayContaining(['plans', ['decisions', evil]]),
        );
      });

      it('ORDER BY comes from the closed map: each sort x order with the id ascending tie-break', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        const expected: Array<[any, any, string]> = [
          [undefined, undefined, 'm.priority_score DESC, m.last_accessed DESC, m.id ASC'],
          ['updatedAt', 'desc', 'm.updated_at DESC, m.id ASC'],
          ['updatedAt', 'asc', 'm.updated_at ASC, m.id ASC'],
          ['createdAt', 'desc', 'm.created_at DESC, m.id ASC'],
          ['createdAt', 'asc', 'm.created_at ASC, m.id ASC'],
          ['priority', 'desc', 'm.priority_score DESC, m.last_accessed DESC, m.id ASC'],
          ['priority', 'asc', 'm.priority_score ASC, m.last_accessed ASC, m.id ASC'],
        ];
        for (const [i, [sort, order, orderBy]] of expected.entries()) {
          await repository.list(TEST_USER_ID, { ...baseListOptions, scope: 'team', sort, order });
          expect(rawSql(i)).toContain(`ORDER BY ${orderBy} LIMIT`);
        }
      });

      it('an unexpected sort/order value cannot reach the SQL text: it falls back to the default ordering', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        const hostile: any = { sort: 'updatedAt; DROP TABLE memories', order: 'asc; --' };
        await repository.list(TEST_USER_ID, { ...baseListOptions, scope: 'team', ...hostile });
        await repository.list(TEST_USER_ID, { ...baseListOptions, scope: 'team', sort: 'constructor' as any });
        for (const i of [0, 1]) {
          expect(rawSql(i)).not.toContain('DROP TABLE');
          expect(rawSql(i)).toContain('ORDER BY m.priority_score DESC, m.last_accessed DESC, m.id ASC LIMIT');
        }
      });

      it('countList runs under SET LOCAL statement_timeout 5000ms in one transaction and applies sectors', async () => {
        prisma.$queryRaw.mockResolvedValue([{ total: 3n }]);
        prisma.$executeRaw.mockResolvedValue(0);
        const opts = { ...baseListOptions, scope: 'team' as const, sectors: ['decisions'] };

        await repository.list(TEST_USER_ID, opts);
        const total = await repository.countList(TEST_USER_ID, opts);

        expect(total).toBe(3);
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(String(prisma.$executeRaw.mock.calls[0][0].join('?'))).toContain("SET LOCAL statement_timeout = '5000ms'");
        const countWhere = rawSql(1).replace(/^.*?FROM memories m WHERE /, '');
        expect(countWhere).toBe(rawSql(0).replace(/^.*?FROM memories m WHERE /, '').split(' ORDER BY')[0]);
      });

      it('countList transaction options outlast the 5000ms statement timeout', async () => {
        prisma.$queryRaw.mockResolvedValue([{ total: 1n }]);
        await repository.countList(TEST_USER_ID, baseListOptions);
        const opts = prisma.$transaction.mock.calls[0][1];
        expect(opts).toEqual({ timeout: 7000, maxWait: 2000 });
        expect(opts.timeout).toBeGreaterThan(5000);
      });

      it('countList propagates a statement timeout error unchanged (the controller decides)', async () => {
        const timeout = Object.assign(new Error('canceling statement'), { code: 'P2010', meta: { code: '57014' } });
        prisma.$queryRaw.mockRejectedValue(timeout);
        await expect(repository.countList(TEST_USER_ID, baseListOptions)).rejects.toBe(timeout);
      });
    });

    it('should order by priority_score when sort is priority', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, sort: 'priority' });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ priority_score: 'desc' }, { last_accessed: 'desc' }, { id: 'asc' }],
        }),
      );
    });

    it('should use default priority ordering when sort is omitted', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, baseListOptions);

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ priority_score: 'desc' }, { last_accessed: 'desc' }, { id: 'asc' }],
        }),
      );
    });

    it('should omit tags filter when tags array is empty', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, tags: [] });

      const call = prisma.memory.findMany.mock.calls[0][0];
      expect(call.where.tags).toBeUndefined();
    });

    // TEMA-2112 — Memory 2.0 fields surface in reads
    it('selects sector/scope/pinned/team_id', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, baseListOptions);

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            sector: true,
            scope: true,
            pinned: true,
            team_id: true,
          }),
        }),
      );
    });
  });

  // ==================== findManyByIds() ====================
  describe('findManyByIds()', () => {
    it('should resolve empty array without calling prisma when ids is empty', async () => {
      const result = await repository.findManyByIds(TEST_USER_ID, TEST_TENANT_ID, [], { includeContent: true });

      expect(result).toEqual([]);
      expect(prisma.memory.findMany).not.toHaveBeenCalled();
    });

    it('should include content in select when includeContent is true', async () => {
      prisma.memory.findMany.mockResolvedValue([]);

      await repository.findManyByIds(TEST_USER_ID, TEST_TENANT_ID, ['a', 'b'], { includeContent: true });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ['a', 'b'] }, user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
          select: expect.objectContaining({ content: true }),
        }),
      );
    });

    it('should omit content from select by default', async () => {
      prisma.memory.findMany.mockResolvedValue([]);

      await repository.findManyByIds(TEST_USER_ID, TEST_TENANT_ID, ['x']);

      const call = prisma.memory.findMany.mock.calls[0][0];
      expect(call.select).not.toHaveProperty('content');
    });

    // TEMA-2112 — Memory 2.0 fields surface in reads
    it('selects sector/scope/pinned/team_id', async () => {
      prisma.memory.findMany.mockResolvedValue([]);

      await repository.findManyByIds(TEST_USER_ID, TEST_TENANT_ID, ['x']);

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            sector: true,
            scope: true,
            pinned: true,
            team_id: true,
          }),
        }),
      );
    });
  });

  // TEMA-2024 correction: findManyByIds' bare user_id filter silently
  // excludes teammates' team-scoped memories, which broke the graph
  // expansion stream's ability to surface colleagues' memories. This
  // block exercises the actual `where` shape passed to prisma.memory.findMany
  // (not a mocked repo return value) so that regression can't hide behind
  // a service-level mock again.
  // ==================== findManyByIdsScoped() ====================
  describe('list(): invalidated rows, sector, scope and tag case (ALY-36.17, AC-28)', () => {
    const whereOfRaw = (call = 0) =>
      String(prisma.$queryRaw.mock.calls[call][0].sql).replace(/\s+/g, ' ').split(' WHERE m.id')[0].replace(/^.*?FROM memories m WHERE /, '').split(' ORDER BY')[0];
    const teamOpts: MemoryListOptions = {
      ...baseListOptions,
      includeTeam: true,
      tenantId: 'ten-1',
      teamIds: ['team-1'],
    };

    it('the owner-only list excludes invalidated rows (Prisma path)', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, baseListOptions);

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID, invalidated_at: null }),
        }),
      );
    });

    it('the owner-only list honours the sector filter', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.list(TEST_USER_ID, { ...baseListOptions, sector: 'decisions' });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ sector: 'decisions' }) }),
      );
    });

    it('the raw owner-only path (orphans) excludes invalidated rows even without the orphan rule', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, { ...baseListOptions, orphansOnly: true });

      expect(whereOfRaw()).toContain('m.user_id = ? AND m.tenant_id = ? AND m.invalidated_at IS NULL');
    });

    it('the visible-union list excludes invalidated rows through the fragment and binds sector and scope', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, { ...teamOpts, sector: 'decisions', scope: 'team' });

      const where = whereOfRaw();
      expect(where).toContain('m.invalidated_at IS NULL');
      expect(where).toContain('m.sector = ?');
      expect(where).toContain('m.scope = ?');
      const values = prisma.$queryRaw.mock.calls[0][0].values;
      expect(values).toEqual(expect.arrayContaining(['decisions', 'team', 'ten-1', ['team-1']]));
    });

    it('countList applies the same sector and scope as list', async () => {
      prisma.$queryRaw.mockResolvedValue([{ total: 0n }]);
      const opts = { ...teamOpts, sector: 'decisions' as const, scope: 'team' as const };

      await repository.list(TEST_USER_ID, opts);
      await repository.countList(TEST_USER_ID, opts);

      const countWhere = String(prisma.$queryRaw.mock.calls[1][0].sql).replace(/\s+/g, ' ').replace(/^.*?FROM memories m WHERE /, '');
      expect(countWhere).toBe(whereOfRaw(0));
    });

    it('tags stay exact (&&) by default and become a bound case-insensitive any-match with tagsIgnoreCase', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, { ...teamOpts, tags: ['React'] });
      await repository.list(TEST_USER_ID, { ...teamOpts, tags: ["R'; DROP TABLE memories;--"], tagsIgnoreCase: true });

      expect(whereOfRaw(0)).toContain('m.tags && ?::text[]');
      const second = whereOfRaw(1);
      expect(second).toContain('lower(t.tag) IN (SELECT lower(w) FROM unnest(?::text[]) AS w)');
      expect(second).not.toContain('DROP TABLE');
      expect(prisma.$queryRaw.mock.calls[1][0].values).toContainEqual(["R'; DROP TABLE memories;--"]);
    });
  });

  describe('findManyByIdsScoped(): hydration batch (ALY-36.17, AC-23)', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

    it('50 ids run in ONE statement', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findManyByIdsScoped(ids(50), TEST_USER_ID, [], { tenantId: 'ten-1' });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('51 or more ids are CHUNKED (not rejected, not dropped): 120 ids -> 50 + 50 + 20, rows concatenated', async () => {
      prisma.$queryRaw.mockImplementation(async (q: any) => (q.values[0] as string[]).map((id) => ({ id })));

      const rows = await repository.findManyByIdsScoped(ids(120), TEST_USER_ID, [], { tenantId: 't' });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
      expect(prisma.$queryRaw.mock.calls.map((c) => (c[0].values[0] as string[]).length)).toEqual([50, 50, 20]);
      expect(rows.map((r) => r.id)).toEqual(ids(120));
    });
  });

  describe('findManyByIdsScoped()', () => {
    const TEST_TEAM_ID = 'test-team-id';

    it('should resolve empty array without calling prisma when ids is empty', async () => {
      const result = await repository.findManyByIdsScoped([], TEST_USER_ID, [TEST_TEAM_ID], { tenantId: 'ten-1' });

      expect(result).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('runs one bound query through the shared visibility fragment, with tenant (AC-04)', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: 'a' }]);

      const rows = await repository.findManyByIdsScoped(
        ['a', 'b'],
        TEST_USER_ID,
        [TEST_TEAM_ID, 'team-2'],
        { tenantId: 'ten-1' },
      );

      expect(rows).toEqual([{ id: 'a' }]);
      expect(prisma.memory.findMany).not.toHaveBeenCalled();
      const q = prisma.$queryRaw.mock.calls[0][0];
      expect(q.sql).toContain("m.scope = 'personal'");
      expect(q.sql).toContain("m.scope = 'team'");
      expect(q.sql).toContain('m.tenant_id =');
      expect(q.sql).toContain('m.archived_at IS NULL');
      expect(q.sql).not.toContain(TEST_TEAM_ID);
      expect(q.values).toEqual(
        expect.arrayContaining([['a', 'b'], TEST_USER_ID, [TEST_TEAM_ID, 'team-2'], 'ten-1']),
      );
    });

    it('binds an empty array for an empty visible set (never team_id IS NULL)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findManyByIdsScoped(['a'], TEST_USER_ID, [], { tenantId: 'ten-1' });

      const q = prisma.$queryRaw.mock.calls[0][0];
      expect(q.values).toContainEqual([]);
      expect(q.sql).not.toMatch(/team_id\s+IS\s+NULL/i);
    });

    it('selects user_id (for owned) and the light columns; content only when asked (ALY-24.2)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findManyByIdsScoped(['a'], TEST_USER_ID, [], { tenantId: 'ten-1' });
      const light = prisma.$queryRaw.mock.calls[0][0].sql;
      for (const c of ['id', 'user_id', 'title', 'tags', 'priority_score', 'sector', 'scope', 'pinned', 'team_id', 'created_at', 'updated_at']) {
        expect(light).toContain(`m.${c}`);
      }
      expect(light).not.toContain('m.content');
      expect(light).not.toContain('m.tenant_id,');

      await repository.findManyByIdsScoped(['a'], TEST_USER_ID, [], { includeContent: true, tenantId: 'ten-1' });
      expect(prisma.$queryRaw.mock.calls[1][0].sql).toContain('m.content');
    });
  });

  // ==================== listIncludingArchived() ====================
  describe('listIncludingArchived()', () => {
    it('should NOT add archived_at filter', () => {
      prisma.memory.findMany.mockResolvedValue([]);

      repository.listIncludingArchived(TEST_USER_ID, baseListOptions);

      const callArgs = prisma.memory.findMany.mock.calls[0][0];
      expect(callArgs.where).not.toHaveProperty('archived_at');
      expect(callArgs.where.user_id).toBe(TEST_USER_ID);
    });
  });

  // ==================== getOwned() ====================
  describe('getOwned()', () => {
    it('should return item with content when withContent is true', async () => {
      const memory = { id: TEST_MEMORY_ID, title: 'Test', content: 'body' };
      prisma.memory.findFirst.mockResolvedValue(memory);

      const result = await repository.getOwned(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, { withContent: true });

      expect(result).toEqual(memory);
      expect(prisma.memory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            ...baseGetSelect,
            content: true,
          }),
        }),
      );
    });

    it('should exclude content from select by default', async () => {
      prisma.memory.findFirst.mockResolvedValue({ id: TEST_MEMORY_ID });

      await repository.getOwned(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID);

      const callArgs = prisma.memory.findFirst.mock.calls[0][0];
      expect(callArgs.select).not.toHaveProperty('content');
    });

    it('should filter by owner and archived_at = null', async () => {
      prisma.memory.findFirst.mockResolvedValue(null);

      await repository.getOwned(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID);

      expect(prisma.memory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: TEST_MEMORY_ID,
            user_id: TEST_USER_ID,
            tenant_id: TEST_TENANT_ID,
            archived_at: null,
          }),
        }),
      );
    });

    it('includeArchived does NOT filter by archived_at', async () => {
      prisma.memory.findFirst.mockResolvedValue(null);

      await repository.getOwned(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, {
        withContent: true,
        includeArchived: true,
      });

      const callArgs = prisma.memory.findFirst.mock.calls[0][0];
      expect(callArgs.where).toEqual({
        id: TEST_MEMORY_ID,
        user_id: TEST_USER_ID,
        tenant_id: TEST_TENANT_ID,
        OR: [{ scope: { not: 'team' } }, { team_id: null }, { team: { deleted_at: null } }],
      });
    });

    // TEMA-2112 + ALY-36.3 — placement/visibility fields surface in both select branches
    it.each([true, false])(
      'selects sector/scope/pinned/team_id/tenant_id/invalidated_at (withContent=%s)',
      async (withContent) => {
        prisma.memory.findFirst.mockResolvedValue(null);

        await repository.getOwned(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, { withContent });

        expect(prisma.memory.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            select: expect.objectContaining({
              user_id: true,
              sector: true,
              scope: true,
              pinned: true,
              team_id: true,
              tenant_id: true,
              invalidated_at: true,
            }),
          }),
        );
      },
    );
  });

  describe('getOwnedEmbeddingState() (ALY-36.11 correction)', () => {
    it('reads the actor\'s active row with a bound embedding-IS-NULL flag', async () => {
      prisma.$queryRaw.mockResolvedValue([{ title: 'T', content: 'c', embedding_missing: true }]);

      const row = await repository.getOwnedEmbeddingState(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID);

      expect(row).toEqual({ title: 'T', content: 'c', embedding_missing: true });
      const q = prisma.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
      const text = q.strings.join('?').replace(/\s+/g, ' ');
      expect(text).toMatch(/\(embedding IS NULL\) AS embedding_missing/);
      expect(text).toMatch(/WHERE id = \? AND user_id = \? AND tenant_id = \? AND archived_at IS NULL AND invalidated_at IS NULL/);
      expect(q.values).toEqual([TEST_MEMORY_ID, TEST_USER_ID, TEST_TENANT_ID]);
    });

    it('returns null when the row is not the actor\'s or not active', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      expect(await repository.getOwnedEmbeddingState(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID)).toBeNull();
    });
  });

  // ==================== getVisible() ====================
  describe('getVisible()', () => {
    const scope = { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] };

    it('runs one parameter-bound query with the shared visibility fragment', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: TEST_MEMORY_ID }]);

      const result = await repository.getVisible(scope, TEST_MEMORY_ID);

      expect(result).toEqual({ id: TEST_MEMORY_ID });
      const sql = prisma.$queryRaw.mock.calls[0][0];
      expect(sql.sql).toContain("m.scope = 'team'");
      expect(sql.sql).toContain('m.invalidated_at IS NULL');
      expect(sql.sql).not.toContain('content');
      expect(sql.values).toEqual(
        expect.arrayContaining([TEST_MEMORY_ID, TEST_USER_ID, ['team-1'], 'ten-1']),
      );
    });

    it('returns null when nothing is visible', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      expect(await repository.getVisible(scope, TEST_MEMORY_ID)).toBeNull();
    });

    it('withContent selects content; includeInvalidated drops the invalidated filter', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.getVisible(scope, TEST_MEMORY_ID, {
        withContent: true,
        includeInvalidated: true,
      });
      const sql = prisma.$queryRaw.mock.calls[0][0];
      expect(sql.sql).toContain('m.content');
      expect(sql.sql).not.toContain('invalidated_at IS NULL');
    });

    it('selects user_id, scope, team_id, tenant_id and invalidated_at', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.getVisible(scope, TEST_MEMORY_ID);
      const text = prisma.$queryRaw.mock.calls[0][0].sql;
      for (const c of ['user_id', 'scope', 'team_id', 'tenant_id', 'invalidated_at']) {
        expect(text).toContain(`m.${c}`);
      }
    });
  });

  // ==================== createUnlessExactDuplicate() ====================
  // TEMA-2138 — the insert must be guarded by a transaction-scoped advisory
  // lock so two concurrent identical saves cannot both pass the check.
  describe('createUnlessExactDuplicate()', () => {
    const baseData = {
      title: 'Same Title',
      content: 'Same content',
      tags: ['tag-1'],
      tenant_id: TEST_TENANT_ID,
    };

    /** SQL text and bound values of a Prisma.sql / tagged-template call. */
    const sqlParts = (call: unknown[]) => {
      const q = call[0] as { strings?: string[]; values?: unknown[] };
      if (Array.isArray(call[0])) {
        return { text: (call[0] as string[]).join('?').replace(/\s+/g, ' '), values: call.slice(1) };
      }
      return { text: (q.strings ?? []).join('?').replace(/\s+/g, ' '), values: q.values ?? [] };
    };

    /**
     * Transaction client whose calls are recorded in invocation order. ALY-36.12:
     * the twin probe is a raw SELECT (tenant, user, active, normalized title)
     * whose rows the repository filters with the shared identity helper;
     * `twinRows` is what that SELECT returns.
     */
    const mkTx = (twinRows: Array<Record<string, unknown>> = []) => {
      const order: string[] = [];
      const insertedRow = { id: TEST_MEMORY_ID, title: 'Same Title', tags: ['tag-1'] };
      const tx = {
        memory: {
          findFirst: jest.fn(),
          create: jest.fn(async () => {
            order.push('create');
            return { id: TEST_MEMORY_ID };
          }),
        },
        tenantUser: { findFirst: jest.fn() },
        $executeRaw: jest.fn(async () => {
          order.push('lock');
          return 1;
        }),
        $queryRaw: jest.fn(async (q: { strings?: string[] }) => {
          const text = (q.strings ?? []).join('?');
          if (/INSERT INTO memories/.test(text)) {
            order.push('insert');
            return [insertedRow];
          }
          order.push('twinProbe');
          return twinRows;
        }),
      };
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
      return { tx, order, insertedRow };
    };
    const twinRow = (over: Record<string, unknown> = {}) => ({
      id: 'existing-id',
      user_id: TEST_USER_ID,
      tenant_id: TEST_TENANT_ID,
      title: 'Same Title',
      content: 'Same content',
      tags: ['tag-1'],
      team_id: null,
      twin_embedding_missing: false,
      ...over,
    });
    const lockKeyOf = async (userId: string, data: Record<string, unknown>) => {
      const { tx } = mkTx();
      await repository.createUnlessExactDuplicate(userId, data as any);
      return (tx.$executeRaw.mock.calls as unknown as unknown[][])[0][1] as string;
    };
    const probeOf = async (userId: string, data: Record<string, unknown>) => {
      const { tx } = mkTx();
      await repository.createUnlessExactDuplicate(userId, data as any);
      return tx.$queryRaw.mock.calls.map(sqlParts).find((c: any) => !/INSERT/.test(c.text))!;
    };
    const vector = { embedding: VEC_A, model: 'gemini-embedding-001' };

    describe('bounded advisory-lock wait (ALY-37.7, AC-14)', () => {
      it('without a deadline option nothing changes: one raw statement, the advisory lock', async () => {
        const { order, tx } = mkTx();
        await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, []);
        expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['lock', 'twinProbe', 'insert']);
      });

      it('sets a transaction-local lock_timeout BEFORE the advisory lock and still runs the twin check and insert', async () => {
        const { order, tx } = mkTx();
        await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], {
          lockWaitMs: 3500,
        });
        const calls = tx.$executeRaw.mock.calls as unknown as unknown[][];
        expect(calls).toHaveLength(2);
        const first = sqlParts(calls[0]);
        const second = sqlParts(calls[1]);
        expect(first.text).toContain("set_config('lock_timeout'");
        expect(first.values).toEqual(['3500ms']);
        expect(second.text).toContain('pg_advisory_xact_lock');
        expect(order).toEqual(['lock', 'lock', 'twinProbe', 'insert']);
      });

      it('never skips the twin check: a twin is still returned as deduplicated', async () => {
        mkTx([twinRow()]);
        const out = await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], {
          lockWaitMs: 1000,
        });
        expect(out.deduplicated).toBe(true);
      });

      it('a lock timeout fails loudly: the error propagates and nothing is inserted', async () => {
        const { tx, order } = mkTx();
        let n = 0;
        tx.$executeRaw.mockImplementation(async () => {
          n += 1;
          if (n === 2) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
          return 1;
        });
        await expect(
          repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], { lockWaitMs: 1000 }),
        ).rejects.toThrow(/lock timeout/);
        expect(order).not.toContain('insert');
      });

      it.each([0, -1, 1.5, NaN])('rejects a non positive integer lockWaitMs %p', async (bad) => {
        mkTx();
        await expect(
          repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], { lockWaitMs: bad }),
        ).rejects.toThrow(/lockWaitMs/);
      });
    });

    it('acquires the advisory lock before the twin probe, then inserts (ALY-36.11: raw INSERT, never memory.create)', async () => {
      const { order, tx } = mkTx();

      await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector);

      expect(order).toEqual(['lock', 'twinProbe', 'insert']);
      expect(tx.memory.create).not.toHaveBeenCalled();
      expect(tx.memory.findFirst).not.toHaveBeenCalled();
    });

    // ALY-36.12 (AC-17/D-20): the lock key and the twin probe are built from ONE
    // identity (tenant, user, normalized title, normalized content hash, sorted
    // normalized tags). One case per column proves it moves BOTH; the classified
    // team (and sector/scope/priority) moves neither.
    describe('identity columns (lock key and twin probe)', () => {
      type Case = { column: string; userId?: string; data: Record<string, unknown> };
      const cases: Case[] = [
        { column: 'tenant', data: { ...baseData, tenant_id: 'other-tenant' } },
        { column: 'user', userId: 'another-user', data: baseData },
        { column: 'normalized title', data: { ...baseData, title: 'Another Title' } },
        { column: 'normalized content', data: { ...baseData, content: 'Different content' } },
        { column: 'sorted normalized tags', data: { ...baseData, tags: ['tag-1', 'tag-2'] } },
      ];

      it.each(cases)('$column alone changes the lock key', async ({ userId, data }) => {
        expect(await lockKeyOf(userId ?? TEST_USER_ID, data)).not.toBe(await lockKeyOf(TEST_USER_ID, baseData));
      });

      // tenant, user and title are bound into the probe SQL ...
      it.each(cases.filter((c) => ['tenant', 'user', 'normalized title'].includes(c.column)))(
        '$column alone changes the twin probe SQL values',
        async ({ userId, data }) => {
          const a = await probeOf(TEST_USER_ID, baseData);
          const b = await probeOf(userId ?? TEST_USER_ID, data);
          expect(b.values).not.toEqual(a.values);
        },
      );

      // ... content and tags are decided by the same identity in the row match.
      it.each(cases.filter((c) => ['normalized content', 'sorted normalized tags'].includes(c.column)))(
        '$column alone makes a row with the base identity NOT a twin',
        async ({ data }) => {
          mkTx([twinRow()]);
          const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, data as any);
          expect(result.deduplicated).toBe(false);
        },
      );

      it('identical identity gives an identical lock key and probe', async () => {
        expect(await lockKeyOf(TEST_USER_ID, baseData)).toBe(await lockKeyOf(TEST_USER_ID, { ...baseData }));
        expect((await probeOf(TEST_USER_ID, baseData)).values).toEqual(
          (await probeOf(TEST_USER_ID, { ...baseData })).values,
        );
      });

      it('the classified team, sector, scope, priority and pinned are NOT identity: same lock key', async () => {
        const personal = await lockKeyOf(TEST_USER_ID, { ...baseData, team_id: null, scope: 'personal', sector: 'knowledge' });
        const inTeam = await lockKeyOf(TEST_USER_ID, {
          ...baseData,
          team_id: 'team-1',
          scope: 'team',
          sector: 'decisions',
          priority_score: 0.8,
          pinned: true,
        });
        expect(personal).toBe(inTeam);
      });

      it('tag order, case-free whitespace and duplicates are the same identity (sorted, normalized, deduped)', async () => {
        const a = await lockKeyOf(TEST_USER_ID, { ...baseData, tags: ['b', 'a', 'a'] });
        const b = await lockKeyOf(TEST_USER_ID, { ...baseData, tags: ['  a ', 'b'] });
        expect(a).toBe(b);
      });

      it('title and content whitespace / NFKC differences are the same identity', async () => {
        const a = await lockKeyOf(TEST_USER_ID, { ...baseData, title: 'Same Title', content: 'Same content' });
        const b = await lockKeyOf(TEST_USER_ID, { ...baseData, title: '  Same\u00a0 Title ', content: 'Same\n content ' });
        expect(a).toBe(b);
        const c = await lockKeyOf(TEST_USER_ID, { ...baseData, content: '\uFF33ame content' }); // fullwidth S
        expect(c).toBe(a);
      });

      it('the twin probe filters tenant, user, active rows and the NORMALIZED title in SQL, and never the team', async () => {
        const probe = await probeOf(TEST_USER_ID, { ...baseData, team_id: 'team-9' });
        expect(probe.text).toMatch(/tenant_id = \?/);
        expect(probe.text).toMatch(/user_id = \?/);
        expect(probe.text).toMatch(/archived_at IS NULL/);
        expect(probe.text).toMatch(/invalidated_at IS NULL/);
        expect(probe.text).toMatch(/normalize\(coalesce\(m\.title, ''\), NFKC\)/);
        expect(probe.text).toMatch(/LIMIT \?/);
        expect(probe.values).toContain(200);
        expect(probe.text).toMatch(/ORDER BY m\.created_at DESC, m\.id/);
        expect(probe.values).toEqual(expect.arrayContaining([TEST_TENANT_ID, TEST_USER_ID, 'Same Title']));
        expect(probe.values).not.toContain('team-9'); // the classified team of this save is never a filter
      });

      // The twin must be a row the saver can still see.
      it('the twin must be visible to the saver: personal, or team scope in one of the saver\'s CURRENT teams (non-NULL team_id)', async () => {
        const { tx } = mkTx();
        await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, undefined, ['team-A', 'team-B']);
        const probe = tx.$queryRaw.mock.calls.map(sqlParts).find((c: any) => !/INSERT/.test(c.text))!;
        expect(probe.text).toMatch(/m\.scope = 'personal' AND m\.user_id = \?/);
        expect(probe.text).toMatch(/m\.team_id IS NOT NULL AND m\.team_id = ANY\(\?::text\[\]\)/);
        expect(probe.values).toEqual(expect.arrayContaining([['team-A', 'team-B']]));
      });

      it('without member teams the team branch binds an empty array (a team row never matches)', async () => {
        const { tx } = mkTx();
        await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData);
        const probe = tx.$queryRaw.mock.calls.map(sqlParts).find((c: any) => !/INSERT/.test(c.text))!;
        expect(probe.values).toEqual(expect.arrayContaining([[]]));
      });
    });

    it('inserts and reports deduplicated=false when no twin exists (the RETURNING row is the memory)', async () => {
      const { insertedRow } = mkTx();

      const result = await repository.createUnlessExactDuplicate(
        TEST_USER_ID,
        baseData,
        vector,
      );

      expect(result.deduplicated).toBe(false);
      expect(result.memory).toBe(insertedRow);
    });

    it('AC-15: the INSERT carries the same columns memory.create wrote, with the vector BOUND and cast, in the lock transaction', async () => {
      const { tx } = mkTx();

      await repository.createUnlessExactDuplicate(
        TEST_USER_ID,
        { ...baseData, priority_score: 0.7, sector: 'decisions', scope: 'team', team_id: 'team-1', pinned: false },
        vector,
      );

      const insert = tx.$queryRaw.mock.calls.map(sqlParts).find((c: any) => /INSERT INTO memories/.test(c.text))!;
      for (const column of [
        'id', 'user_id', 'tenant_id', 'title', 'content', 'tags', 'priority_score', 'access_count',
        'last_accessed', 'created_at', 'updated_at', 'sector', 'scope', 'team_id', 'pinned',
        'embedding', 'embedding_model', 'embedded_at',
      ]) {
        expect(insert.text).toMatch(new RegExp(`\\b${column}\\b`));
      }
      expect(insert.text).toMatch(/\?::text\[\]/);
      expect(insert.text).toMatch(/\?::vector/);
      expect(insert.text).toMatch(/\?::timestamp\(3\)/);
      expect(insert.text).toMatch(/RETURNING/);
      expect(insert.values).toEqual(
        expect.arrayContaining([
          TEST_USER_ID, TEST_TENANT_ID, 'Same Title', 'Same content', ['tag-1'], 0.7, 0,
          'decisions', 'team', 'team-1', false, TEXT_A, 'gemini-embedding-001',
        ]),
      );
      // uuid like Prisma's @default(uuid()), generated here
      expect(insert.values[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(insert.text).not.toContain('0.25,0.5');
    });

    it('omits the placement columns when not provided so schema defaults apply, and never writes a vector without one', async () => {
      const { tx } = mkTx();

      await repository.createUnlessExactDuplicate(TEST_USER_ID, { content: 'legacy', tenant_id: TEST_TENANT_ID });

      const insert = tx.$queryRaw.mock.calls.map(sqlParts).find((c: any) => /INSERT INTO memories/.test(c.text))!;
      const columns = insert.text.slice(insert.text.indexOf('(') + 1, insert.text.indexOf(')'));
      for (const absent of ['sector', 'scope', 'team_id', 'pinned', 'embedding']) {
        expect(columns).not.toMatch(new RegExp(`\\b${absent}\\b`));
      }
      expect(columns).toMatch(/\btitle\b/);
    });

    it('refuses a memory without an organization and never looks one up in the memberships (ALY-331 BR-01)', async () => {
      const { tx } = mkTx();
      await expect(repository.createUnlessExactDuplicate(TEST_USER_ID, { content: 'content' })).rejects.toBeInstanceOf(BadRequestException);

      expect(tx.tenantUser.findFirst).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    // ALY-342 AC-22, BR-05, BR-12
    describe('the plan and a replacement', () => {
      const withSteps = (rowsInvalidated: number) => {
        const { tx, order } = mkTx();
        (tx.memory as any).updateMany = jest.fn(async () => (order.push('invalidate'), { count: rowsInvalidated }));
        return { tx, order };
      };
      const steps = (order: string[]) => ({
        assertRoom: async () => void order.push('plan'),
        replace: { targetId: 'mem-old', afterInsert: async (_tx: unknown, _id: string, replaced: boolean) => void order.push(`relation ${replaced}`) },
      });

      it.each([
        ['the own memory: the count does not grow, so the plan is not asked', 1, ['lock', 'twinProbe', 'invalidate', 'insert', 'relation true']],
        ['a memory that is not the saver\'s: the plan decides before the insert', 0, ['lock', 'twinProbe', 'invalidate', 'plan', 'insert', 'relation false']],
      ])('replacing %s', async (_case, rows, expected) => {
        const { tx, order } = withSteps(rows);
        const { memory } = await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], steps(order));
        expect(order).toEqual(expected);
        expect(memory.id).toBe(TEST_MEMORY_ID);
        // the replaced row names the very id that is inserted
        const inserted = sqlParts(tx.$queryRaw.mock.calls.at(-1)!).values[0];
        expect((tx.memory as any).updateMany.mock.calls[0][0].data.invalidated_by).toBe(inserted);
      });

      it('asks the plan for a plain save, and for nothing when the memory is already known', async () => {
        const plain = mkTx();
        const { assertRoom } = steps(plain.order);
        await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], { assertRoom });
        expect(plain.order).toEqual(['lock', 'twinProbe', 'plan', 'insert']);

        const known = mkTx([twinRow()]);
        await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector, [], steps(known.order));
        expect(known.order).toEqual(['lock', 'twinProbe']);
      });
    });

    it('skips the insert and returns the twin when one already exists', async () => {
      const row = twinRow();
      const { tx } = mkTx([row]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector);

      expect(result.deduplicated).toBe(true);
      expect(result.memory).toEqual(expect.objectContaining({ id: 'existing-id' }));
      expect(result.twinEmbeddingMissing).toBe(false);
      expect(tx.$queryRaw.mock.calls.map(sqlParts).some((c: any) => /INSERT/.test(c.text))).toBe(false);
    });

    it('AC-16: reports a twin whose embedding is NULL so the caller can repair it', async () => {
      const { tx } = mkTx([twinRow({ twin_embedding_missing: true })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData, vector);

      expect(result).toEqual(expect.objectContaining({ deduplicated: true, twinEmbeddingMissing: true }));
      const probe = sqlParts(tx.$queryRaw.mock.calls[0]);
      expect(probe.text).toMatch(/embedding IS NULL/);
      expect(result.memory).not.toHaveProperty('twin_embedding_missing');
    });

    it('AC-17: a twin that landed in team T is still the twin for a retry classified personal (team excluded)', async () => {
      mkTx([twinRow({ team_id: 'team-T', scope: 'team' })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, {
        ...baseData,
        team_id: null,
        scope: 'personal',
      });

      expect(result.deduplicated).toBe(true);
      expect(result.memory.id).toBe('existing-id');
    });

    it('AC-17: and the reverse (personal twin, retry classified to team T)', async () => {
      mkTx([twinRow({ team_id: null, scope: 'personal' })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, {
        ...baseData,
        team_id: 'team-T',
        scope: 'team',
      });

      expect(result.deduplicated).toBe(true);
    });

    it('AC-17: the same text with different tags is NEW information (no twin)', async () => {
      mkTx([twinRow({ tags: ['tag-1'] })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, {
        ...baseData,
        tags: ['tag-1', 'tag-2'],
      });

      expect(result.deduplicated).toBe(false);
    });

    it('AC-17: tag order, case-free whitespace and duplicates do not break the match', async () => {
      mkTx([twinRow({ tags: ['b', 'a'] })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, {
        ...baseData,
        tags: [' a', 'b ', 'a'],
      });

      expect(result.deduplicated).toBe(true);
    });

    it('matches content through the shared normalization (whitespace, NFKC), not byte equality', async () => {
      mkTx([twinRow({ content: 'Same   content\n' })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData);

      expect(result.deduplicated).toBe(true);
    });

    it('different content under the same title is not a twin', async () => {
      mkTx([twinRow({ content: 'Other content entirely' })]);

      const result = await repository.createUnlessExactDuplicate(TEST_USER_ID, baseData);

      expect(result.deduplicated).toBe(false);
    });

    it('refuses a memory without an organization and never looks one up in the memberships (ALY-331 BR-01)', async () => {
      const { tx } = mkTx();

      await expect(
        repository.createUnlessExactDuplicate(TEST_USER_ID, {
          content: 'no organization',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.tenantUser.findFirst).not.toHaveBeenCalled();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
  });

  // ==================== update() ====================
  describe('update()', () => {
    it('should update memory fields', async () => {
      // ALY-38.9: title/content go through the raw v2-nulling statement
      // (dual-write-repository.spec.ts); the Prisma path stays for the rest.
      const dto: UpdateMemoryDto = {
        tags: ['new-tag'],
        priority_score: 0.9,
      };
      const updated = { id: TEST_MEMORY_ID, ...dto };
      prisma.memory.update.mockResolvedValue(updated);

      const result = await repository.update(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, dto);

      expect(result).toEqual(updated);
      expect(prisma.memory.update).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID, user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
        data: expect.objectContaining({
          tags: ['new-tag'],
          priority_score: 0.9,
        }),
      });
    });

    it('should re-throw errors from Prisma', async () => {
      const genericError = new Error('Timeout');
      prisma.memory.update.mockRejectedValue(genericError);

      const dto: UpdateMemoryDto = { tags: ['x'] };

      await expect(
        repository.update(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, dto),
      ).rejects.toThrow('Timeout');
    });

    // TEMA-2112 — sector change persists sector and (service-derived) pinned
    it('persists sector and pinned when provided', async () => {
      prisma.memory.update.mockResolvedValue({ id: TEST_MEMORY_ID });

      await repository.update(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, {
        sector: 'preferences',
        pinned: true,
      });

      expect(prisma.memory.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sector: 'preferences',
            pinned: true,
          }),
        }),
      );
    });
  });

  // ==================== delete() ====================
  describe('delete()', () => {
    it('should delete by id and userId', async () => {
      prisma.memory.delete.mockResolvedValue({ id: TEST_MEMORY_ID });

      const result = await repository.delete(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID);

      expect(result).toEqual({ id: TEST_MEMORY_ID });
      expect(prisma.memory.delete).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID, user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
      });
    });
  });

  // ==================== updateAccessCount() ====================
  describe('updateAccessCount()', () => {
    it('should increment access_count and update last_accessed', async () => {
      prisma.memory.update.mockResolvedValue({ id: TEST_MEMORY_ID, access_count: 5 });

      const result = await repository.updateAccessCount(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID);

      expect(result).toEqual({ id: TEST_MEMORY_ID, access_count: 5 });
      expect(prisma.memory.update).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID, user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
        data: {
          access_count: { increment: 1 },
          last_accessed: expect.any(Date),
        },
      });
    });
  });

  // ==================== applyAccessBatch() ====================
  // ALY-36.20 (AC-27, D-28): the access-count flush. Ordered FOR UPDATE SKIP LOCKED
  // restricted by the READER's visibility, then access_count + n and GREATEST(last_accessed).
  describe('applyAccessBatch() (ALY-36.20, AC-27)', () => {
    const reader = { userId: 'reader-1', tenantId: 'ten-1', teamIds: ['team-1', 'team-2'] };
    const t1 = new Date('2026-03-01T10:00:00.000Z');
    const t2 = new Date('2026-03-01T10:00:02.000Z');
    let tx: { $executeRaw: jest.Mock; $queryRaw: jest.Mock };

    beforeEach(() => {
      tx = { $executeRaw: jest.fn().mockResolvedValue(1), $queryRaw: jest.fn() };
      prisma.$transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    });

    const sqlOf = (call: unknown[]) => call[0] as Prisma.Sql;

    it('does nothing for an empty batch', async () => {
      const result = await repository.applyAccessBatch(reader, []);
      expect(result).toEqual({ applied: [], contended: [] });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('locks the visible rows in id order with SKIP LOCKED, restricted by the reader visibility', async () => {
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);

      await repository.applyAccessBatch(reader, [
        { id: 'b', count: 2, lastAccessedAt: t2 },
        { id: 'a', count: 1, lastAccessedAt: t1 },
      ]);

      const select = sqlOf(tx.$queryRaw.mock.calls[0]);
      expect(select.sql).toMatch(/ORDER BY m\.id\s+FOR NO KEY UPDATE OF m SKIP LOCKED/);
      expect(select.sql).toMatch(/m\.invalidated_at IS NULL/);
      expect(select.sql).toMatch(/m\.scope = 'personal' AND m\.user_id = /);
      expect(select.sql).toMatch(/m\.tenant_id/);
      // ids sorted, reader, teams and tenant bound (never inlined).
      expect(select.values).toEqual(expect.arrayContaining([['a', 'b'], 'reader-1', ['team-1', 'team-2'], 'ten-1']));
      expect(select.sql).not.toContain('reader-1');
    });

    it('adds the counts and moves last_accessed forward only (GREATEST), from bound arrays, for the locked ids in order', async () => {
      tx.$queryRaw.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);

      const result = await repository.applyAccessBatch(reader, [
        { id: 'b', count: 2, lastAccessedAt: t2 },
        { id: 'a', count: 1, lastAccessedAt: t1 },
      ]);

      const update = sqlOf(tx.$executeRaw.mock.calls[1]);
      expect(update.sql).toMatch(/access_count = m\.access_count \+ v\.n/);
      expect(update.sql).toMatch(
        /last_accessed = GREATEST\(m\.last_accessed, LEAST\(v\.t, \(now\(\) AT TIME ZONE 'UTC'\)::timestamp\(3\)\)\)/,
      );
      expect(update.sql).toMatch(/unnest\(/);
      expect(update.values).toEqual([['a', 'b'], [1, 2], [t1.toISOString(), t2.toISOString()]]);
      expect(update.sql).not.toMatch(/user_id/);
      expect(result).toEqual({ applied: ['a', 'b'], contended: [] });
    });

    it('skips rows locked by someone else: they are updated by nobody and reported as contended', async () => {
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: 'a' }]) // locked by us
        .mockResolvedValueOnce([{ id: 'b' }]); // visible, but held by an author's merge

      const result = await repository.applyAccessBatch(reader, [
        { id: 'a', count: 1, lastAccessedAt: t1 },
        { id: 'b', count: 3, lastAccessedAt: t1 },
        { id: 'hidden', count: 1, lastAccessedAt: t1 },
      ]);

      expect(sqlOf(tx.$executeRaw.mock.calls[1]).values[0]).toEqual(['a']);
      const probe = sqlOf(tx.$queryRaw.mock.calls[1]);
      expect(probe.sql).not.toMatch(/FOR UPDATE/);
      expect(probe.values).toEqual(expect.arrayContaining([['b', 'hidden']]));
      expect(result).toEqual({ applied: ['a'], contended: ['b'] });
    });

    it('writes nothing when no row could be locked', async () => {
      tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      const result = await repository.applyAccessBatch(reader, [{ id: 'x', count: 1, lastAccessedAt: t1 }]);

      expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // only the lock_timeout setting
      expect(result).toEqual({ applied: [], contended: [] });
    });

    it('sets a defensive local lock_timeout first', async () => {
      tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      await repository.applyAccessBatch(reader, [{ id: 'x', count: 1, lastAccessedAt: t1 }]);
      const first = tx.$executeRaw.mock.calls[0];
      expect(String((first[0] as TemplateStringsArray)[0])).toContain("set_config('lock_timeout'");
    });
  });

  // ==================== invalidate() ====================
  describe('invalidate() (ALY-36.9, AC-07/AC-34)', () => {
    const NEW_ID = 'mem-new';
    const OLD_ID = 'mem-old';
    const ACTOR = 'user-actor';

    const createMockTx = () => ({
      memory: { updateMany: jest.fn() },
    });

    it('takes the actor first and carries user_id = actor, not archived, not invalidated in the WHERE; returns the row count', async () => {
      const tx = createMockTx();
      tx.memory.updateMany.mockResolvedValue({ count: 1 });

      const result = await repository.invalidate(tx as any, ACTOR, TEST_TENANT_ID, OLD_ID, NEW_ID);

      expect(result).toBe(1);
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
      expect(tx.memory.updateMany).toHaveBeenCalledWith({
        where: { id: OLD_ID, user_id: ACTOR, tenant_id: TEST_TENANT_ID, invalidated_at: null, archived_at: null },
        data: {
          invalidated_at: expect.any(Date),
          invalidated_by: NEW_ID,
          updated_at: expect.any(Date),
        },
      });
    });

    it('returns 0 for a target the actor did not author (the WHERE matched nothing)', async () => {
      const tx = createMockTx();
      tx.memory.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        repository.invalidate(tx as any, 'intruder', TEST_TENANT_ID, OLD_ID, NEW_ID),
      ).resolves.toBe(0);
      expect(tx.memory.updateMany.mock.calls[0][0].where.user_id).toBe('intruder');
    });

    it('is idempotent - second call is a no-op (0) and does not overwrite', async () => {
      const tx = createMockTx();
      tx.memory.updateMany.mockResolvedValueOnce({ count: 1 });
      tx.memory.updateMany.mockResolvedValueOnce({ count: 0 });

      expect(await repository.invalidate(tx as any, ACTOR, TEST_TENANT_ID, OLD_ID, NEW_ID)).toBe(1);
      expect(await repository.invalidate(tx as any, ACTOR, TEST_TENANT_ID, OLD_ID, 'mem-newer')).toBe(0);
      for (const c of tx.memory.updateMany.mock.calls) {
        expect(c[0].where).toEqual({
          id: OLD_ID,
          user_id: ACTOR,
          tenant_id: TEST_TENANT_ID,
          invalidated_at: null,
          archived_at: null,
        });
      }
    });

    it('throws BadRequestException on self-supersede', async () => {
      const tx = createMockTx();

      await expect(
        repository.invalidate(tx as any, ACTOR, TEST_TENANT_ID, OLD_ID, OLD_ID),
      ).rejects.toThrow(BadRequestException);
      await expect(
        repository.invalidate(tx as any, ACTOR, TEST_TENANT_ID, OLD_ID, OLD_ID),
      ).rejects.toThrow('memories.self_supersede');
      expect(tx.memory.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('updateAggregatedLocked() (ALY-36.8)', () => {
    const lockedRow = {
      id: TEST_MEMORY_ID,
      title: 'Old title',
      content: 'base',
      tags: ['a'],
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
    };
    const sqlOf = (call: unknown[]) => {
      if (Array.isArray(call[0])) return (call[0] as string[]).join('?').replace(/\s+/g, ' ');
      const q = call[0] as { sql?: string; strings?: string[] };
      return (q.sql ?? q.strings?.join('?') ?? '').replace(/\s+/g, ' ');
    };
    let tx: ReturnType<typeof createMockPrisma>;
    const pgError = (code: string, message = 'canceling statement due to lock timeout') =>
      new Prisma.PrismaClientKnownRequestError(`Raw query failed. Code: \`${code}\`. Message: \`${message}\``, {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code, message },
      });

    beforeEach(() => {
      tx = createMockPrisma();
      prisma.$transaction.mockImplementation(async (cb: (t: unknown) => unknown) => cb(tx));
      tx.$queryRaw.mockResolvedValue([lockedRow]);
      tx.$executeRaw.mockResolvedValue(1);
    });

    /** The guarded write is the raw UPDATE (the call after the lock_timeout set_config). */
    const writeCall = () => {
      const call = tx.$executeRaw.mock.calls[1] as unknown[];
      const q = call[0] as { strings: string[]; values: unknown[] };
      return { text: q.strings.join('?').replace(/\s+/g, ' '), values: q.values };
    };

    it('locks the row (FOR UPDATE, not archived, not invalidated, owned) and sets a bound lock_timeout first', async () => {
      const compute = jest.fn().mockReturnValue({ kind: 'write', content: 'base+x', tags: ['a', 'b'] });

      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, compute);

      const lockCall = tx.$executeRaw.mock.calls[0];
      expect(sqlOf(lockCall)).toContain("set_config('lock_timeout'");
      expect(lockCall.slice(1)).toEqual(['3000ms']);
      const select = tx.$queryRaw.mock.calls[0];
      const sql = sqlOf(select);
      expect(sql).toMatch(/FROM memories WHERE id = \? AND user_id = \? AND tenant_id = \? AND archived_at IS NULL AND invalidated_at IS NULL FOR UPDATE/);
      expect((select[0] as { values: unknown[] }).values).toEqual([TEST_MEMORY_ID, TEST_USER_ID, TEST_TENANT_ID]);
      expect(compute).toHaveBeenCalledWith(lockedRow);
      const write = writeCall();
      expect(write.text).toMatch(/UPDATE memories SET content = \?, tags = \?::text\[\], updated_at = \?::timestamp\(3\)/);
      expect(write.text).toMatch(/WHERE id = \? AND user_id = \? AND tenant_id = \? AND invalidated_at IS NULL AND archived_at IS NULL/);
      expect(write.values).toEqual(expect.arrayContaining(['base+x', ['a', 'b'], TEST_MEMORY_ID, TEST_USER_ID, TEST_TENANT_ID]));
      expect(tx.memory.updateMany).not.toHaveBeenCalled();
      expect(result).toEqual({
        kind: 'updated',
        row: lockedRow,
        updated: { title: 'Old title', content: 'base+x', tags: ['a', 'b'], updated_at: expect.any(Date), vectorWritten: false },
      });
    });

    it('AC-15: a vector whose text hash equals the merged row text is written in the SAME statement (bound, cast)', async () => {
      const hash = embeddedTextHash('Old title', 'base+x');
      const compute = () => ({ kind: 'write' as const, content: 'base+x', tags: ['a'] });

      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, compute, {
        vector: { embedding: VEC_B, model: 'gemini-embedding-001', textHash: hash },
      });

      const write = writeCall();
      expect(write.text).toMatch(/embedding = \?::vector/);
      expect(write.text).toMatch(/embedded_at = NOW\(\)/);
      expect(write.values).toContain(TEXT_B);
      expect(result).toEqual(expect.objectContaining({ kind: 'updated', updated: expect.objectContaining({ vectorWritten: true }) }));
    });

    it('AC-15/D-21: a vector embedded for OTHER text is never stored: the row gets embedding NULL and embedded_at NULL', async () => {
      const compute = () => ({ kind: 'write' as const, content: 'concurrent-merge', tags: ['a'] });

      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, compute, {
        vector: { embedding: VEC_B, model: 'm', textHash: embeddedTextHash('Old title', 'something else') },
      });

      const write = writeCall();
      expect(write.text).toMatch(/embedding = NULL, embedding_model = NULL, embedded_at = NULL/);
      expect(write.values).not.toContain(TEXT_B);
      expect(result).toEqual(expect.objectContaining({ updated: expect.objectContaining({ vectorWritten: false }) }));
    });

    it('a write without any vector option never leaves the old vector on changed content (embedding NULL)', async () => {
      await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, () => ({ kind: 'write', content: 'c', tags: [] }));
      expect(writeCall().text).toMatch(/embedding = NULL, embedding_model = NULL, embedded_at = NULL/);
    });

    it('runs everything in ONE transaction whose Prisma timeout exceeds the lock timeout', async () => {
      await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, () => ({ kind: 'write', content: 'c', tags: [] }), {
        lockTimeoutMs: 250,
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const opts = prisma.$transaction.mock.calls[0][1];
      expect(opts.timeout).toBeGreaterThan(250);
      expect(opts.maxWait).toBeGreaterThan(0);
      expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual(['250ms']);
    });

    it('returns skipped (no write) when compute decides NOOP or over-cap', async () => {
      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, () => ({
        kind: 'skip',
        reason: 'contained',
      }));

      expect(result).toEqual({ kind: 'skipped', reason: 'contained', row: lockedRow });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // only the lock_timeout set_config
    });

    it('returns not_found when no row is locked (archived, invalidated, foreign or gone)', async () => {
      tx.$queryRaw.mockResolvedValue([]);
      const compute = jest.fn();

      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, compute);

      expect(result).toEqual({ kind: 'not_found' });
      expect(compute).not.toHaveBeenCalled();
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('returns not_found when the guarded write touches no row', async () => {
      tx.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, () => ({
        kind: 'write',
        content: 'c',
        tags: [],
      }));

      expect(result).toEqual({ kind: 'not_found' });
    });

    it('maps SQLSTATE 55P03 (Prisma P2010 meta.code) to lock_timeout', async () => {
      tx.$queryRaw.mockRejectedValue(pgError('55P03'));

      const result = await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, jest.fn());

      expect(result).toEqual({ kind: 'lock_timeout' });
    });

    it('maps a top-level code 55P03 to lock_timeout', async () => {
      tx.$queryRaw.mockRejectedValue(Object.assign(new Error('boom'), { code: '55P03' }));

      expect(await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, jest.fn())).toEqual({
        kind: 'lock_timeout',
      });
    });

    it('maps the exact Postgres lock-timeout text (case-insensitive) when no structured code is present', async () => {
      tx.$queryRaw.mockRejectedValue(new Error('ERROR: Canceling Statement due to LOCK TIMEOUT'));

      expect(await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, jest.fn())).toEqual({
        kind: 'lock_timeout',
      });
    });

    it.each([
      ['a P1001 connection error', Object.assign(new Error("Can't reach database server"), { code: 'P1001' })],
      ['a generic timeout error', new Error('timeout exceeded when trying to connect')],
      ['a Postgres statement timeout (57014)', pgError('57014', 'canceling statement due to statement timeout')],
      ['a Prisma P2028 transaction timeout', Object.assign(new Error('Transaction already closed: timeout'), { code: 'P2028' })],
      ['a deadlock (40P01)', pgError('40P01', 'deadlock detected')],
      ['a message that merely mentions lock_not_available', new Error('lock_not_available was documented')],
    ])('rethrows %s instead of mapping it to lock_timeout', async (_label, error) => {
      tx.$queryRaw.mockRejectedValue(error);

      await expect(repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, jest.fn())).rejects.toBe(error);
    });

    it('rolls back (no write) and rethrows when compute throws', async () => {
      const boom = new Error('compute failed');

      await expect(
        repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, () => {
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it.each([0, 1.5, -1, NaN])('rejects lockTimeoutMs=%p instead of building a bad setting', async (lockTimeoutMs) => {
      await expect(
        repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, jest.fn(), { lockTimeoutMs }),
      ).rejects.toThrow(/lockTimeoutMs/);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('runs the optional test seam after the locked read and before the write', async () => {
      const order: string[] = [];
      tx.$queryRaw.mockImplementation(async () => {
        order.push('select');
        return [lockedRow];
      });
      tx.$executeRaw.mockImplementation(async (...args: unknown[]) => {
        const first = args[0] as { strings?: string[] } | string[];
        const text = (Array.isArray(first) ? first : (first.strings ?? [])).join('?');
        if (/UPDATE memories/.test(text)) order.push('write');
        return 1;
      });

      await repository.updateAggregatedLocked(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, () => ({ kind: 'write', content: 'c', tags: [] }), {
        afterLockedRead: async () => {
          order.push('hook');
        },
      });

      expect(order).toEqual(['select', 'hook', 'write']);
    });
  });

  describe('updateWithEmbedding() (ALY-36.11, AC-18: PATCH in ONE statement)', () => {
    const ACTOR = TEST_USER_ID;
    const observed = { title: 'Old title', content: 'old content' };
    const vector = { embedding: VEC_B, model: 'gemini-embedding-001' };
    const row = { id: TEST_MEMORY_ID, title: 'New title', content: 'old content', updated_at: new Date('2026-02-01T00:00:00Z') };
    const stmt = () => {
      const q = prisma.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
      return { text: q.strings.join('?').replace(/\s+/g, ' '), values: q.values };
    };

    beforeEach(() => {
      prisma.$queryRaw.mockResolvedValue([row]);
    });

    it('rejects a vector of the wrong dimension before SQL (AC-30)', async () => {
      await expect(
        repository.updateWithEmbedding(ACTOR, TEST_TENANT_ID, TEST_MEMORY_ID, { title: 'New title' }, { embedding: [0.5, 0.25], model: 'm' }, observed),
      ).rejects.toThrow(/must have 768 dimensions, got 2/);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('is one UPDATE ... RETURNING carrying the changed fields, the bound vector, the model and embedded_at', async () => {
      const result = await repository.updateWithEmbedding(ACTOR, TEST_TENANT_ID, TEST_MEMORY_ID, { title: 'New title' }, vector, observed);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const { text, values } = stmt();
      expect(text).toMatch(/UPDATE memories SET title = \?/);
      expect(text).toMatch(/updated_at = \?::timestamp\(3\)/);
      expect(text).toMatch(/embedding_model = CASE WHEN content = \? THEN \? ELSE NULL END/);
      expect(text).toMatch(/embedded_at = CASE WHEN content = \? THEN NOW\(\) ELSE NULL END/);
      expect(text).toMatch(/WHERE id = \? AND user_id = \?/);
      expect(text).toMatch(/RETURNING/);
      expect(values).toEqual(expect.arrayContaining(['New title', TEXT_B, 'gemini-embedding-001', TEST_MEMORY_ID, ACTOR]));
      expect(text).not.toContain('0.5,0.25');
      expect(result).toBe(row);
    });

    it('stores the vector only while the unchanged field still equals what was embedded (else embedding NULL, never stale)', async () => {
      await repository.updateWithEmbedding(ACTOR, TEST_TENANT_ID, TEST_MEMORY_ID, { title: 'New title' }, vector, observed);

      const { text, values } = stmt();
      // title is supplied, content is not: the content that was embedded must still be there.
      expect(text).toMatch(/CASE WHEN content = \? THEN \?::vector ELSE NULL END/);
      expect(text).not.toMatch(/coalesce\(title, ''\) = \?/);
      expect(values).toContain('old content');
    });

    it('guards BOTH fields when neither is supplied by the patch fields (title and content unchanged by SET)', async () => {
      await repository.updateWithEmbedding(ACTOR, TEST_TENANT_ID, TEST_MEMORY_ID, { tags: ['t'] }, vector, observed);
      const { text } = stmt();
      expect(text).toMatch(/coalesce\(title, ''\) = \? AND content = \?/);
    });

    it('needs no field guard when the patch sets both title and content', async () => {
      await repository.updateWithEmbedding(ACTOR, TEST_TENANT_ID, TEST_MEMORY_ID, { title: 'T', content: 'C' }, vector, observed);
      expect(stmt().text).toMatch(/CASE WHEN TRUE THEN \?::vector ELSE NULL END/);
    });

    it('throws not_found when the owned row is gone (0 rows)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await expect(
        repository.updateWithEmbedding(ACTOR, TEST_TENANT_ID, TEST_MEMORY_ID, { title: 'x' }, vector, observed),
      ).rejects.toThrow('memories.not_found');
    });
  });

  describe('listRelocationCandidates()', () => {
    it('filters personal/knowledge, active memories only, and returns a total for pagination', async () => {
      const rows = [
        {
          id: 'mem-1',
          title: 'T',
          content: 'C',
          tags: ['knowledge'],
          created_at: new Date(),
          updated_at: new Date(),
        },
      ];
      prisma.memory.findMany.mockResolvedValue(rows);
      prisma.memory.count.mockResolvedValue(1);
      prisma.$transaction.mockImplementation(
        (queries: Promise<unknown>[]) => Promise.all(queries),
      );

      const result = await repository.listRelocationCandidates(TEST_USER_ID, TEST_TENANT_ID, {
        limit: 20,
        offset: 0,
      });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            user_id: TEST_USER_ID,
            tenant_id: TEST_TENANT_ID,
            scope: 'personal',
            sector: 'knowledge',
            archived_at: null,
            invalidated_at: null,
          },
          take: 20,
          skip: 0,
        }),
      );
      expect(prisma.memory.count).toHaveBeenCalledWith({
        where: {
          user_id: TEST_USER_ID,
          tenant_id: TEST_TENANT_ID,
          scope: 'personal',
          sector: 'knowledge',
          archived_at: null,
          invalidated_at: null,
        },
      });
      expect(result).toEqual({ candidates: rows, total: 1 });
    });
  });

  describe('findPinnedPreferences()', () => {
    const TENANT = 'tenant-a';

    it('queries pinned preferences for the user in the given tenant, active only, ordered by priority then recency, capped by the default item budget', async () => {
      const rows = [
        {
          id: 'pref-1',
          title: 'Coding style',
          content: 'Prefers tabs over spaces',
          tags: ['preference'],
          created_at: new Date('2026-01-01'),
          updated_at: new Date('2026-01-02'),
        },
      ];
      prisma.memory.findMany.mockResolvedValue(rows);

      const result = await repository.findPinnedPreferences(TEST_USER_ID, TENANT);

      expect(prisma.memory.findMany).toHaveBeenCalledWith({
        where: {
          user_id: TEST_USER_ID,
          tenant_id: TENANT,
          OR: [{ scope: { not: 'team' } }, { team_id: null }, { team: { deleted_at: null } }],
          sector: 'preferences',
          pinned: true,
          archived_at: null,
          invalidated_at: null,
        },
        orderBy: [{ priority_score: 'desc' }, { updated_at: 'desc' }],
        select: {
          id: true,
          title: true,
          content: true,
          tags: true,
          created_at: true,
          updated_at: true,
        },
        take: 20,
      });
      expect(result).toEqual(rows);
    });

    it('respects an explicit maxItems override as the `take` cap', async () => {
      prisma.memory.findMany.mockResolvedValue([]);

      await repository.findPinnedPreferences(TEST_USER_ID, TENANT, { maxItems: 5 });

      expect(prisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5 }),
      );
    });

    it('returns an empty array when the user has no pinned preferences', async () => {
      prisma.memory.findMany.mockResolvedValue([]);

      const result = await repository.findPinnedPreferences(TEST_USER_ID, TENANT);

      expect(result).toEqual([]);
    });

    it('stops accumulating once the char budget would be exceeded, but always keeps the first item', async () => {
      const makeRow = (id: string, len: number) => ({
        id,
        title: id,
        content: 'x'.repeat(len),
        tags: [],
        created_at: new Date(),
        updated_at: new Date(),
      });
      // First item alone already exceeds the char budget; it must still
      // be returned (never an empty briefing just because one preference
      // is long). The second item would push the cumulative total over
      // budget again, so it must be dropped.
      const rows = [makeRow('big', 9000), makeRow('second', 100)];
      prisma.memory.findMany.mockResolvedValue(rows);

      const result = await repository.findPinnedPreferences(TEST_USER_ID, TENANT, {
        maxChars: 8000,
      });

      expect(result).toEqual([rows[0]]);
    });

    it('keeps adding items while the cumulative char count stays within budget', async () => {
      const makeRow = (id: string, len: number) => ({
        id,
        title: id,
        content: 'x'.repeat(len),
        tags: [],
        created_at: new Date(),
        updated_at: new Date(),
      });
      const rows = [makeRow('a', 100), makeRow('b', 100), makeRow('c', 100)];
      prisma.memory.findMany.mockResolvedValue(rows);

      const result = await repository.findPinnedPreferences(TEST_USER_ID, TENANT, {
        maxChars: 250,
      });

      expect(result).toEqual([rows[0], rows[1]]);
    });
    it('applies the default 8,000-char budget when no options are given', async () => {
      const makeRow = (id: string, len: number) => ({
        id,
        title: id,
        content: 'x'.repeat(len),
        tags: [],
        created_at: new Date(),
        updated_at: new Date(),
      });
      // 4,000 + 4,000 = 8,000 fits exactly; the third row would exceed it.
      const rows = [makeRow('a', 4000), makeRow('b', 4000), makeRow('c', 1)];
      prisma.memory.findMany.mockResolvedValue(rows);

      const result = await repository.findPinnedPreferences(TEST_USER_ID, TENANT);

      expect(result).toEqual([rows[0], rows[1]]);
    });
  });

  describe('relocateToTeam()', () => {
    it('updates scope/team_id/sector/pinned only for a personal, non-invalidated memory owned by the caller', async () => {
      prisma.memory.updateMany.mockResolvedValue({ count: 1 });
      prisma.memory.findFirst.mockResolvedValue({ id: TEST_MEMORY_ID, scope: 'team' });

      const result = await repository.relocateToTeam(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, {
        sector: 'decisions',
        teamId: 'team-1',
        pinned: false,
      });

      expect(prisma.memory.updateMany).toHaveBeenCalledWith({
        where: {
          id: TEST_MEMORY_ID,
          user_id: TEST_USER_ID,
          tenant_id: TEST_TENANT_ID,
          scope: 'personal',
          invalidated_at: null,
        },
        data: {
          scope: 'team',
          team_id: 'team-1',
          sector: 'decisions',
          pinned: false,
          updated_at: expect.any(Date),
        },
      });
      expect(result).toEqual({ id: TEST_MEMORY_ID, scope: 'team' });
    });

    it('returns null (no-op) when the memory is already relocated, invalidated, or not owned', async () => {
      prisma.memory.updateMany.mockResolvedValue({ count: 0 });

      const result = await repository.relocateToTeam(TEST_USER_ID, TEST_TENANT_ID, TEST_MEMORY_ID, {
        sector: 'decisions',
        teamId: 'team-1',
        pinned: false,
      });

      expect(result).toBeNull();
      expect(prisma.memory.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('getStats()', () => {
    const TEST_TEAM_ID = 'test-team-id';
    const OTHER_TEAM_ID = 'other-team-id';
    const TEAMS = [TEST_TEAM_ID, OTHER_TEAM_ID];

    const mkTx = () => ({
      $executeRaw: jest.fn().mockResolvedValue(undefined),
      $queryRaw: jest.fn(),
    });

    const EMPTY_AGGREGATE = [
      { orphans: 0n, top_id: null, top_title: null, top_count: null },
    ];

    // Dispatch $queryRaw by SQL content instead of call order so the
    // tests stay immune to the ordering inside the Promise.all.
    const dispatchQueryRaw = (
      tx: ReturnType<typeof mkTx>,
      {
        aggregateRows = EMPTY_AGGREGATE as unknown[],
        sectorRows = [] as unknown[],
        scopeRows = [] as unknown[],
        countRows = [{ total: 0n, active: 0n, archived: 0n }] as unknown[],
        relationRows = [{ relations_total: 0n }] as unknown[],
      } = {},
    ) => {
      tx.$queryRaw.mockImplementation((sql: any) => {
        const text = String(sql?.sql ?? sql ?? '');
        if (text.includes('GROUP BY m.sector')) {
          return Promise.resolve(sectorRows);
        }
        if (text.includes('GROUP BY m.scope')) {
          return Promise.resolve(scopeRows);
        }
        if (text.includes('relation_counts')) {
          return Promise.resolve(aggregateRows);
        }
        if (text.includes('relations_total')) {
          return Promise.resolve(relationRows);
        }
        return Promise.resolve(countRows);
      });
    };

    const run = async (
      tx: ReturnType<typeof mkTx>,
      teams: string[] = TEAMS,
      tenantId: string | null = 'ten-1',
    ) => {
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
      return repository.getStats(TEST_USER_ID, teams, tenantId);
    };

    const sqlOf = (tx: ReturnType<typeof mkTx>, needle: string) =>
      tx.$queryRaw.mock.calls
        .map((call: any[]) => call[0])
        .find((sql: any) => String(sql?.sql ?? '').includes(needle));

    it('maps aggregate rows into MemoryStatsRaw', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx, {
        countRows: [{ total: 10n, active: 8n, archived: 2n }],
        relationRows: [{ relations_total: 15n }],
        aggregateRows: [
          { orphans: 3n, top_id: 'mem-top', top_title: 'Root', top_count: 5n },
        ],
      });

      const stats = await run(tx, []);

      expect(stats.total).toBe(10);
      expect(stats.active).toBe(8);
      expect(stats.archived).toBe(2);
      expect(stats.relationsTotal).toBe(15);
      expect(stats.orphans).toBe(3);
      expect(stats.topConnected).toEqual({
        id: 'mem-top',
        title: 'Root',
        relationCount: 5,
      });
    });

    it('every aggregate uses the shared fragment incl. tenant, binding user, teams and tenant (AC-04, NFR-01/02)', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx);

      expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
      for (const [sql] of tx.$queryRaw.mock.calls) {
        const text = String(sql.sql);
        expect(text).toMatch(/\w+\.scope = 'team'/);
        expect(text).toContain('tenant_id =');
        expect(text).not.toContain(TEST_TEAM_ID);
        expect(text).not.toContain(OTHER_TEAM_ID);
        expect(sql.values).toEqual(
          expect.arrayContaining([TEST_USER_ID, TEAMS, 'ten-1']),
        );
      }
    });

    it('counts total/active/archived over visible rows without the invalidated filter on the base set', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx);

      const text = String(sqlOf(tx, 'AS archived').sql).replace(/\s+/g, ' ');
      expect(text).toContain('FILTER (WHERE m.archived_at IS NULL AND m.invalidated_at IS NULL)');
      expect(text).toContain('FILTER (WHERE m.archived_at IS NOT NULL AND m.user_id =');
      expect(text).not.toMatch(/AND m\.invalidated_at IS NULL\)\s*$/);
    });

    it('total and archived counts hide other authors\' archived rows', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx);

      const text = String(sqlOf(tx, 'AS archived').sql).replace(/\s+/g, ' ');
      expect(text).toContain('COUNT(*) FILTER (WHERE m.archived_at IS NULL OR m.user_id =');
      expect(text).toContain('COUNT(*) FILTER (WHERE m.archived_at IS NOT NULL AND m.user_id =');
      expect(text).toContain('FILTER (WHERE m.archived_at IS NULL AND m.invalidated_at IS NULL)');
    });

    it('counts relationsTotal only when both endpoints are visible (AC-05)', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx);

      const q = sqlOf(tx, 'relations_total');
      const text = String(q.sql).replace(/\s+/g, ' ');
      expect(text).toContain('mr.invalidated_at IS NULL');
      expect(text).toMatch(/JOIN memories src ON src\.id = mr\.source_id AND/);
      expect(text).toMatch(/JOIN memories tgt ON tgt\.id = mr\.target_id AND/);
      expect(text).toContain("src.scope = 'team'");
      expect(text).toContain("tgt.scope = 'team'");
      expect(text).toContain('src.archived_at IS NULL OR src.user_id =');
      expect(text).toContain('tgt.archived_at IS NULL OR tgt.user_id =');
    });

    it('counts per-memory relations only toward visible peers (AC-05/AC-31) via inner joins', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx);

      const cteSql = sqlOf(tx, 'relation_counts');
      const numbered: string = cteSql.text;
      const counts = numbered
        .slice(numbered.indexOf('relation_counts AS'), numbered.indexOf('top AS'))
        .replace(/\s+/g, ' ');
      expect(counts).not.toMatch(/(LEFT|RIGHT|FULL)\s+(OUTER\s+)?JOIN\s+memories\s+peer/i);
      for (const [peerCol, selfCol] of [
        ['target_id', 'source_id'],
        ['source_id', 'target_id'],
      ]) {
        expect(counts).toMatch(
          new RegExp(
            `JOIN memories peer ON peer\\.id = mr\\.${peerCol} AND \\(\\(\\(peer\\.scope = 'personal'.*peer\\.tenant_id = \\$\\d+ AND \\(peer\\.archived_at IS NULL OR peer\\.user_id = \\$\\d+\\)\\) WHERE mr\\.${selfCol} = am\\.id AND mr\\.invalidated_at IS NULL`,
          ),
        );
      }
      expect(counts).toContain('FROM active_memories am');
      expect(String(cteSql.sql)).toContain('WHERE relation_count = 0');
      expect(String(cteSql.sql)).not.toContain(TEST_TEAM_ID);
    });

    it('binds an empty array (never null) for a caller with no teams', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx, []);

      for (const [sql] of tx.$queryRaw.mock.calls) {
        expect(sql.values).toContainEqual([]);
        expect(sql.values).not.toContain(null);
        expect(String(sql.sql)).not.toMatch(/team_id\s+IS\s+NULL/i);
      }
    });

    it('maps bySector rows converting bigints and snake_case', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx, {
        sectorRows: [
          { sector: 'knowledge', count: 4n, recent_count: 2n },
          { sector: 'preferences', count: 1n, recent_count: 0n },
        ],
      });

      const stats = await run(tx);

      expect(stats.bySector).toEqual([
        { sector: 'knowledge', count: 4, recentCount: 2 },
        { sector: 'preferences', count: 1, recentCount: 0 },
      ]);
    });

    it('maps byScope rows converting bigints', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx, {
        scopeRows: [
          { scope: 'personal', count: 3n },
          { scope: 'team', count: 2n },
        ],
      });

      const stats = await run(tx);

      expect(stats.byScope).toEqual([
        { scope: 'personal', count: 3 },
        { scope: 'team', count: 2 },
      ]);
    });

    it('returns empty bySector/byScope when there are no active memories', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      const stats = await run(tx);

      expect(stats.bySector).toEqual([]);
      expect(stats.byScope).toEqual([]);
    });

    it('runs all aggregate queries inside the timed transaction', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      await run(tx);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(String(tx.$executeRaw.mock.calls[0][0])).toContain('statement_timeout');
      expect(tx.$queryRaw).toHaveBeenCalledTimes(5);
    });

    it('returns null topConnected when aggregate lacks a winner', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx);

      const stats = await run(tx, []);

      expect(stats.topConnected).toBeNull();
      expect(stats.orphans).toBe(0);
    });

    it('returns null topConnected when top_count is null even if top_id is set', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx, {
        aggregateRows: [{ orphans: 0n, top_id: 'x', top_title: 'T', top_count: null }],
      });

      const stats = await run(tx, []);

      expect(stats.topConnected).toBeNull();
    });

    it('treats missing orphans in aggregate as zero', async () => {
      const tx = mkTx();
      dispatchQueryRaw(tx, {
        aggregateRows: [{ top_id: null, top_title: null, top_count: null }],
      });

      const stats = await run(tx, []);

      expect(stats.orphans).toBe(0);
    });
  });

  describe('listTagNames() (ALY-126 BR-06, AC-10)', () => {
    const sqlOf = () => String(prisma.$queryRaw.mock.calls[0][0].sql).replace(/\s+/g, ' ');

    it('returns the tag names as string[] in the order the query yields', async () => {
      prisma.$queryRaw.mockResolvedValue([{ tag: 'b' }, { tag: 'a' }]);
      const tags = await repository.listTagNames(TEST_USER_ID, ['team-1'], 'tenant-1');
      expect(tags).toEqual(['b', 'a']);
    });

    it('groups unnest(tags), orders by frequency then name, caps with a bound constant and filters active rows', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.listTagNames(TEST_USER_ID, ['team-1'], 'tenant-1');
      const q = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlOf();
      expect(sql).toContain('unnest(m.tags)');
      expect(sql).toContain('GROUP BY t.tag');
      expect(sql).toContain('ORDER BY COUNT(*) DESC, t.tag ASC');
      expect(sql).toContain('m.archived_at IS NULL');
      expect(sql).toContain('m.invalidated_at IS NULL');
      expect(sql).toMatch(/LIMIT \?/);
      expect(q.values).toContain(TAG_NAMES_LIMIT);
      expect(TAG_NAMES_LIMIT).toBe(100);
    });

    it('scopes by the shared visibility fragment (user, teams, tenant bound, never interpolated)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.listTagNames(TEST_USER_ID, ['team-1'], 'tenant-1');
      const q = prisma.$queryRaw.mock.calls[0][0];
      expect(q.values).toContain(TEST_USER_ID);
      expect(q.values).toContainEqual(['team-1']);
      expect(q.values).toContain('tenant-1');
      expect(sqlOf()).not.toContain(TEST_USER_ID);
    });

    it('runs under the 5s statement timeout with explicit tx options', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.listTagNames(TEST_USER_ID, [], 'tenant-1');
      expect(String(prisma.$executeRaw.mock.calls[0][0].join?.('') ?? prisma.$executeRaw.mock.calls[0][0])).toContain('statement_timeout');
      expect(prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: 7000, maxWait: 2000 });
    });
  });
});
