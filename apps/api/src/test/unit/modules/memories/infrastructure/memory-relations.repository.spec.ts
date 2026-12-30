import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import {
  MemoryRelationsRepository,
  CreateMemoryRelationInput,
} from '../../../../../modules/memories/infrastructure/memory-relations.repository.js';

const createMockPrisma = () => ({
  memory: { findMany: jest.fn() },
  memoryRelation: {
    create: jest.fn(),
    createMany: jest.fn(),
    findMany: jest.fn(),
  },
  $queryRaw: jest.fn(),
  $executeRawUnsafe: jest.fn(),
  $transaction: jest.fn(
    async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $executeRaw: jest.fn().mockResolvedValue(undefined),
        $executeRawUnsafe: jest.fn().mockResolvedValue(undefined),
        $queryRaw: jest.fn().mockResolvedValue([]),
      }),
  ),
});

const createMockTx = () => ({
  memory: { findMany: jest.fn() },
  memoryRelation: {
    create: jest.fn(),
    createMany: jest.fn(),
  },
});

const NEW_ID = 'mem-new';
const buildInput = (
  overrides: Partial<CreateMemoryRelationInput> = {},
): CreateMemoryRelationInput => ({
  source_id: NEW_ID,
  target_id: 'mem-a',
  relation_type: 'extends',
  strength: 0.85,
  created_by: 'system:llm',
  ...overrides,
});

const scope = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] };

import { assertSafeAlias } from '../../../../../modules/memories/infrastructure/memory-relations.repository.js';

describe('SQL alias validation (ALY-36.22, AC-30)', () => {
  it('accepts plain identifiers', () => {
    for (const alias of ['m', 'peer', 'fm', 'src_1', '_x']) expect(() => assertSafeAlias(alias)).not.toThrow();
  });
  it.each(['m; DROP', 'm.id', 'M', '1a', '', "m'", 'm -- x'])('rejects %j', (alias) => {
    expect(() => assertSafeAlias(alias)).toThrow('invalid sql alias');
  });
});

describe('MemoryRelationsRepository', () => {
  let repository: MemoryRelationsRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    jest.clearAllMocks();
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemoryRelationsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    repository = module.get(MemoryRelationsRepository);
  });

  describe('createMany() actor guard (ALY-36.9, AC-07/AC-34)', () => {
    const ACTOR = 'user-1';
    const OWNED_TARGET = 'mem-own';
    const OTHER = 'mem-other';

    /** memory.findMany answers by id list; rows are { id, user_id }. */
    const world = (db: { memory: { findMany: jest.Mock } }, owners: Record<string, string>) => {
      db.memory.findMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] }; user_id?: string } }) =>
          where.id.in
            .filter((id) => id in owners && (where.user_id === undefined || owners[id] === where.user_id))
            .map((id) => ({ id, user_id: owners[id] })),
      );
    };
    const written = (db: { memoryRelation: { createMany: jest.Mock } }) =>
      db.memoryRelation.createMany.mock.calls.flatMap((c) =>
        c[0].data.map((d: CreateMemoryRelationInput) => `${d.target_id}:${d.relation_type}`),
      );

    it('returns 0 and touches nothing for an empty batch', async () => {
      expect(await repository.createMany(ACTOR, 'tenant-1', [])).toBe(0);
      expect(prisma.memory.findMany).not.toHaveBeenCalled();
      expect(prisma.memoryRelation.createMany).not.toHaveBeenCalled();
    });

    it('writes every type toward owned targets and returns the count', async () => {
      world(prisma, { [NEW_ID]: ACTOR, [OWNED_TARGET]: ACTOR });
      prisma.memoryRelation.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));

      const count = await repository.createMany(ACTOR, 'tenant-1', [
        buildInput({ target_id: OWNED_TARGET, relation_type: 'supersedes' }),
        buildInput({ target_id: OWNED_TARGET, relation_type: 'depends_on' }),
      ]);

      expect(count).toBe(2);
      expect(written(prisma)).toEqual([`${OWNED_TARGET}:supersedes`, `${OWNED_TARGET}:depends_on`]);
    });

    it('limits non-owned targets to similar/contradicts: others are dropped, not written', async () => {
      world(prisma, { [NEW_ID]: ACTOR, [OTHER]: 'someone-else' });
      prisma.memoryRelation.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));

      const count = await repository.createMany(
        ACTOR, 'tenant-1',
        (['supersedes', 'extends', 'depends_on', 'caused_by', 'similar', 'contradicts'] as const).map(
          (relation_type) => buildInput({ target_id: OTHER, relation_type }),
        ),
      );

      expect(count).toBe(2);
      expect(written(prisma)).toEqual([`${OTHER}:similar`, `${OTHER}:contradicts`]);
    });

    it('caps non-owned edges at RELATION_CAP_PER_SAVE (5) per call, keeping input order', async () => {
      const owners: Record<string, string> = { [NEW_ID]: ACTOR };
      const inputs = Array.from({ length: 8 }, (_, i) => {
        owners[`t${i}`] = 'someone-else';
        return buildInput({ target_id: `t${i}`, relation_type: 'similar' });
      });
      world(prisma, owners);
      prisma.memoryRelation.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));

      expect(await repository.createMany(ACTOR, 'tenant-1', inputs)).toBe(5);
      expect(written(prisma)).toEqual(['t0', 't1', 't2', 't3', 't4'].map((t) => `${t}:similar`));
    });

    it('does not count owned-target edges against the non-owned cap', async () => {
      const owners: Record<string, string> = { [NEW_ID]: ACTOR };
      const inputs = [];
      for (let i = 0; i < 6; i++) {
        owners[`o${i}`] = ACTOR;
        inputs.push(buildInput({ target_id: `o${i}`, relation_type: 'extends' }));
      }
      world(prisma, owners);
      prisma.memoryRelation.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));

      expect(await repository.createMany(ACTOR, 'tenant-1', inputs)).toBe(6);
    });

    it('writes nothing when the SOURCE is not owned by the actor', async () => {
      world(prisma, { [NEW_ID]: 'someone-else', [OWNED_TARGET]: ACTOR });

      expect(await repository.createMany(ACTOR, 'tenant-1', [buildInput({ target_id: OWNED_TARGET, relation_type: 'similar' })])).toBe(0);
      expect(prisma.memoryRelation.createMany).not.toHaveBeenCalled();
    });

    it('drops edges toward a target that does not exist', async () => {
      world(prisma, { [NEW_ID]: ACTOR });

      expect(await repository.createMany(ACTOR, 'tenant-1', [buildInput({ target_id: 'ghost', relation_type: 'similar' })])).toBe(0);
      expect(prisma.memoryRelation.createMany).not.toHaveBeenCalled();
    });

    it('asks the database for the actor-owned ids with user_id = actor in the WHERE', async () => {
      world(prisma, { [NEW_ID]: ACTOR });
      await repository.createMany(ACTOR, 'tenant-1', [buildInput()]);
      expect(prisma.memory.findMany.mock.calls[0][0].where.user_id).toBe(ACTOR);
    });

    it('uses the provided transaction client and skips duplicates', async () => {
      const tx = createMockTx();
      world(tx, { [NEW_ID]: ACTOR, [OWNED_TARGET]: ACTOR });
      tx.memoryRelation.createMany.mockResolvedValue({ count: 1 });

      const count = await repository.createMany(ACTOR, 'tenant-1', [buildInput({ target_id: OWNED_TARGET })], tx as any);

      expect(count).toBe(1);
      expect(prisma.memoryRelation.createMany).not.toHaveBeenCalled();
      expect(prisma.memory.findMany).not.toHaveBeenCalled();
      expect(tx.memoryRelation.createMany).toHaveBeenCalledWith({
        data: [buildInput({ target_id: OWNED_TARGET })],
        skipDuplicates: true,
      });
    });

    describe('foreign-target lookup is tenant/visibility filtered (ALY-36.21, defence in depth)', () => {
      type Row = {
        id: string;
        user_id: string;
        scope: string;
        tenant_id: string | null;
        invalidated_at: Date | null;
      };
      const rows: Row[] = [
        { id: NEW_ID, user_id: ACTOR, scope: 'personal', tenant_id: 'tenant-1', invalidated_at: null },
        { id: 'team-ok', user_id: 'mate', scope: 'team', tenant_id: 'tenant-1', invalidated_at: null },
        { id: 'other-tenant', user_id: 'mate', scope: 'team', tenant_id: 'tenant-2', invalidated_at: null },
        { id: 'their-personal', user_id: 'mate', scope: 'personal', tenant_id: 'tenant-1', invalidated_at: null },
        { id: 'dead', user_id: 'mate', scope: 'team', tenant_id: 'tenant-1', invalidated_at: new Date() },
      ];
      beforeEach(() => {
        prisma.memory.findMany.mockImplementation(async ({ where }: any) =>
          rows.filter(
            (r) =>
              where.id.in.includes(r.id) &&
              (where.user_id === undefined || r.user_id === where.user_id) &&
              (where.scope === undefined || r.scope === where.scope) &&
              (where.invalidated_at === undefined || r.invalidated_at === where.invalidated_at) &&
              (where.tenant_id === undefined || r.tenant_id === where.tenant_id),
          ),
        );
        prisma.memoryRelation.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));
      });

      it('writes toward a live team row of the same tenant', async () => {
        expect(await repository.createMany(ACTOR, 'tenant-1', [buildInput({ target_id: 'team-ok', relation_type: 'similar' })])).toBe(1);
      });

      it.each(['other-tenant', 'their-personal', 'dead'])(
        'drops an edge toward %s (foreign tenant, another user personal row, invalidated)',
        async (target) => {
          expect(await repository.createMany(ACTOR, 'tenant-1', [buildInput({ target_id: target, relation_type: 'similar' })])).toBe(0);
          expect(prisma.memoryRelation.createMany).not.toHaveBeenCalled();
        },
      );

      it('binds the filter in the foreign lookup WHERE', async () => {
        await repository.createMany(ACTOR, 'tenant-1', [buildInput({ target_id: 'team-ok', relation_type: 'similar' })]);
        const foreign = prisma.memory.findMany.mock.calls[1][0].where;
        expect(foreign).toMatchObject({
          id: { in: ['team-ok'] },
          scope: 'team',
          invalidated_at: null,
          tenant_id: 'tenant-1',
        });
        expect(foreign).not.toHaveProperty('user_id');
      });
    });

    it('create() is a one-edge createMany with the same guard', async () => {
      world(prisma, { [NEW_ID]: ACTOR, [OTHER]: 'someone-else' });
      prisma.memoryRelation.createMany.mockImplementation(async ({ data }) => ({ count: data.length }));

      expect(await repository.create(ACTOR, 'tenant-1', buildInput({ target_id: OTHER, relation_type: 'supersedes' }))).toBe(0);
      expect(await repository.create(ACTOR, 'tenant-1', buildInput({ target_id: OTHER, relation_type: 'contradicts' }))).toBe(1);
    });
  });

  describe('findOutgoing()', () => {
    it('excludes invalidated relations by default', async () => {
      prisma.memoryRelation.findMany.mockResolvedValue([]);

      await repository.findOutgoing(NEW_ID);

      expect(prisma.memoryRelation.findMany).toHaveBeenCalledWith({
        where: { source_id: NEW_ID, invalidated_at: null },
      });
    });

    it('includes invalidated relations when includeInvalidated=true', async () => {
      prisma.memoryRelation.findMany.mockResolvedValue([]);

      await repository.findOutgoing(NEW_ID, { includeInvalidated: true });

      const call = prisma.memoryRelation.findMany.mock.calls[0][0];
      expect(call.where).toEqual({ source_id: NEW_ID });
      expect(call.where).not.toHaveProperty('invalidated_at');
    });
  });

  describe('findIncoming()', () => {
    it('excludes invalidated relations by default (target-side)', async () => {
      prisma.memoryRelation.findMany.mockResolvedValue([]);

      await repository.findIncoming(NEW_ID);

      expect(prisma.memoryRelation.findMany).toHaveBeenCalledWith({
        where: { target_id: NEW_ID, invalidated_at: null },
      });
    });

    it('includes invalidated relations when includeInvalidated=true', async () => {
      prisma.memoryRelation.findMany.mockResolvedValue([]);

      await repository.findIncoming(NEW_ID, { includeInvalidated: true });

      const call = prisma.memoryRelation.findMany.mock.calls[0][0];
      expect(call.where).toEqual({ target_id: NEW_ID });
      expect(call.where).not.toHaveProperty('invalidated_at');
    });
  });

  describe('findGraph()', () => {
    const rootId = 'root-1';

    const queryAsText = () => {
      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      // Prisma.sql produces a Sql value with a readable `sql` property.
      return sqlObj.sql ?? sqlObj.strings?.join('?') ?? String(sqlObj);
    };

    it('runs a recursive CTE with visited[] anti-cycle and DISTINCT ON', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: rootId, title: 'Root', tags: [], priority_score: 0.5, sector: 'knowledge', created_at: new Date(), invalidated_at: null, depth: 0 },
      ]);

      await repository.findGraph(rootId, scope, { maxDepth: 2, limit: 50 });

      const sql = queryAsText();
      expect(sql).toContain('WITH RECURSIVE');
      expect(sql).toContain('visited');
      expect(sql).toContain('DISTINCT ON');
      expect(sql).toContain('user_id');
    });

    it('filters relations by type when relationTypes is non-empty', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, {
        maxDepth: 2,
        limit: 50,
        relationTypes: ['extends', 'supersedes'],
      });

      const sql = queryAsText();
      expect(sql).toContain('relation_type = ANY');
    });

    it('omits the relation_type filter when relationTypes is empty', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, {
        maxDepth: 2,
        limit: 50,
        relationTypes: [],
      });

      const sql = queryAsText();
      expect(sql).not.toContain('relation_type = ANY');
    });

    it('includes invalidated_at IS NULL filter by default', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, { maxDepth: 2, limit: 50 });

      const sql = queryAsText();
      expect(sql).toContain('invalidated_at IS NULL');
    });

    it('drops the invalidated_at filter when includeInvalidated=true', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, {
        maxDepth: 2,
        limit: 50,
        includeInvalidated: true,
      });

      const sql = queryAsText();
      expect(sql).not.toContain('invalidated_at IS NULL');
    });

    it('authorizes the root and EVERY hop with the shared fragment (team + tenant), bound', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, { maxDepth: 3, limit: 50 });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql: string = sqlObj.sql;
      expect(sql).toContain('m.team_id = ANY(');
      expect(sql).toContain('neighbor.team_id = ANY(');
      expect(sql).toContain('m.tenant_id');
      expect(sql).toContain('neighbor.tenant_id');
      expect(sql).not.toMatch(/\.user_id = \$\d+\s+(?!OR)/);
      expect(sqlObj.values).toContainEqual(['team-1']);
      expect(sqlObj.values).toContain('tenant-1');
      expect(sql).not.toContain('tenant-1');
    });

    it('lets a visible invalidated ROOT through (D-15) but not invalidated hops by default', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, { maxDepth: 2, limit: 50 });

      const sql: string = prisma.$queryRaw.mock.calls[0][0].sql;
      expect(sql).not.toContain('m.invalidated_at IS NULL');
      // hops are filtered on the D-13 masked expression, not the raw column
      expect(sql).not.toContain('neighbor.invalidated_at IS NULL');
      expect(sql).toMatch(/NOT EXISTS[^]*inv\.user_id <> neighbor\.user_id[^]*END\) IS NULL/);
    });

    it('stays bounded: depth guard in the recursion and a LIMIT on the result', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, { maxDepth: 3, limit: 50 });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      expect(sqlObj.sql).toContain('g.depth <');
      expect(sqlObj.sql).toContain('LIMIT');
      expect(sqlObj.values).toContain(50);
    });

    it('D-13: node invalidated_at is reported only for an invalidation by the node author', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, { maxDepth: 2, limit: 50 });

      const sql: string = prisma.$queryRaw.mock.calls[0][0].sql;
      expect(sql).toContain('inv.user_id <> fm.user_id');
    });

    it('BR-07: the final SELECT reads the sector from the already-visible node rows (no new join)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph(rootId, scope, { maxDepth: 2, limit: 50 });

      const sql = String(prisma.$queryRaw.mock.calls[0][0].sql).replace(/\s+/g, ' ');
      const finalSelect = sql.slice(sql.lastIndexOf('SELECT d.id'));
      expect(finalSelect).toContain('fm.sector AS sector');
      expect(finalSelect).toContain('FROM deduped d JOIN memories fm ON fm.id = d.id');
      // neighbours are filtered by the shared visibility fragment before the final SELECT
      expect(sql.slice(0, sql.lastIndexOf('SELECT d.id'))).toContain('neighbor.');
      expect(sql.match(/JOIN memories/g)).toHaveLength(2);
    });

    it('computes maxDepthReached from the returned rows', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: 'r', title: 'R', tags: [], priority_score: 0.5, sector: 'knowledge', created_at: new Date(), invalidated_at: null, depth: 0 },
        { id: 'a', title: 'A', tags: [], priority_score: 0.5, sector: 'knowledge', created_at: new Date(), invalidated_at: null, depth: 1 },
        { id: 'b', title: 'B', tags: [], priority_score: 0.5, sector: 'knowledge', created_at: new Date(), invalidated_at: null, depth: 2 },
      ]);

      const result = await repository.findGraph(rootId, scope, { maxDepth: 3, limit: 50 });

      expect(result.nodes).toHaveLength(3);
      expect(result.maxDepthReached).toBe(2);
    });

    it('returns empty nodes and maxDepthReached=0 when root is not found', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      const result = await repository.findGraph('nonexistent', scope, { maxDepth: 2, limit: 50 });

      expect(result).toEqual({ nodes: [], maxDepthReached: 0 });
    });
  });

  describe('findGraph() bounds (ALY-36.17, AC-23, D-26)', () => {
    it('clamps depth to 3 and nodes to 200 when called from inside the code', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph('r', scope, { maxDepth: 99, limit: 100000 });

      const { values } = prisma.$queryRaw.mock.calls[0][0];
      expect(values).toContain(3);
      expect(values).toContain(200);
      expect(values).not.toContain(99);
      expect(values).not.toContain(100000);
    });

    it('leaves in-range values alone', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findGraph('r', scope, { maxDepth: 2, limit: 50 });

      const { values } = prisma.$queryRaw.mock.calls[0][0];
      expect(values).toContain(2);
      expect(values).toContain(50);
    });
  });

  describe('findEdges()', () => {
    it('returns [] without hitting Prisma when nodeIds is empty', async () => {
      const result = await repository.findEdges([], scope);

      expect(result).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('filters edges whose endpoints are in the passed node set, joined on user_id', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findEdges(['a', 'b', 'c'], scope);

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).toContain('source_id = ANY');
      expect(sql).toContain('target_id = ANY');
      expect(sql).toContain('invalidated_at IS NULL');
      // the shared visibility fragment on BOTH endpoints, not trust-on-caller
      expect(sql).toContain('src.team_id = ANY(');
      expect(sql).toContain('tgt.team_id = ANY(');
      expect(sql).toContain('src.tenant_id');
      expect(sql).toContain('tgt.tenant_id');
    });
  });

  describe('findDirectRelations()', () => {
    it('issues two UNION ALL queries when direction=both', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findDirectRelations(NEW_ID, scope);

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).toContain("'outgoing'");
      expect(sql).toContain("'incoming'");
      expect(sql).toContain('UNION ALL');
    });

    it('issues only the outgoing side when direction=outgoing', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findDirectRelations(NEW_ID, scope, { direction: 'outgoing' });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).toContain("'outgoing'");
      expect(sql).not.toContain("'incoming'");
    });

    it('authorizes the peer with the shared fragment (team + tenant), bound', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findDirectRelations(NEW_ID, scope, { direction: 'outgoing' });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).toContain('peer.team_id = ANY(');
      expect(sql).toContain('peer.tenant_id');
      expect(sqlObj.values).toContainEqual(['team-1']);
      expect(sqlObj.values).toContain('tenant-1');
      expect(sql).not.toContain('team-1');
      expect(sql).not.toContain('tenant-1');
    });

    it('hides invalidated peers by default and exposes them only on opt-in', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.findDirectRelations(NEW_ID, scope, { direction: 'outgoing' });
      const byDefault = prisma.$queryRaw.mock.calls[0][0].sql;
      expect(byDefault).not.toContain('peer.invalidated_at IS NULL');
      expect(byDefault).toMatch(/END\) IS NULL/);

      await repository.findDirectRelations(NEW_ID, scope, {
        direction: 'outgoing',
        includeInvalidated: true,
      });
      const optIn = prisma.$queryRaw.mock.calls[1][0].sql;
      expect(optIn).not.toMatch(/END\) IS NULL/);
    });

    it('D-13: reports peer invalidation only when the invalidator is the peer author', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.findDirectRelations(NEW_ID, scope, { direction: 'outgoing' });
      const sql: string = prisma.$queryRaw.mock.calls[0][0].sql;
      expect(sql).toContain('peer.invalidated_by');
      expect(sql).toContain('inv.user_id <> peer.user_id');
      // only a CONFIRMED cross-author invalidator masks it: a missing one reads as invalidated
      expect(sql).toContain('NOT EXISTS (SELECT 1 FROM memories inv WHERE inv.id = peer.invalidated_by');
      // user_id comparison only; the invalidator need not be visible
      expect(sql).not.toContain('inv.team_id');
      expect(sql).not.toContain('inv.scope');
    });
  });

  describe('findNeighborsForMemories() (ALY-36.5)', () => {
    const sqlOf = () => prisma.$queryRaw.mock.calls[0][0];

    it('returns [] without a query for no hit ids', async () => {
      expect(await repository.findNeighborsForMemories([], scope)).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('authorizes BOTH the hit and the peer with the shared fragment, in both directions', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findNeighborsForMemories(['h1'], scope);

      const { sql, values } = sqlOf();
      expect(sql).toContain("'outgoing'");
      expect(sql).toContain("'incoming'");
      for (const alias of ['hit', 'peer']) {
        expect(sql).toContain(`${alias}.team_id = ANY(`);
        expect(sql).toContain(`${alias}.tenant_id`);
      }
      expect(sql).not.toContain('peer.user_id = $');
      // 2 directions x (hit + peer) team sets, all bound
      expect(
        values.filter((v: unknown) => Array.isArray(v) && v[0] === 'team-1'),
      ).toHaveLength(4);
      expect(values).toContainEqual(['h1']);
      expect(sql).not.toContain('team-1');
      expect(sql).not.toContain('tenant-1');
    });

    it('excludes invalidated peers by default and includes them on opt-in', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.findNeighborsForMemories(['h1'], scope);
      expect(sqlOf().sql).not.toContain('peer.invalidated_at IS NULL');
      expect(sqlOf().sql).toMatch(/END\) IS NULL/);

      prisma.$queryRaw.mockClear();
      await repository.findNeighborsForMemories(['h1'], scope, { includeInvalidated: true });
      expect(sqlOf().sql).not.toMatch(/END\) IS NULL/);
      expect(sqlOf().sql).not.toContain('mr.invalidated_at IS NULL');
    });

    it('chunks the hit ids to the hydration batch of 50 (120 ids -> 50 + 50 + 20) and joins the rows (ALY-36.17, AC-23)', async () => {
      const ids = Array.from({ length: 120 }, (_, i) => `h${i}`);
      prisma.$queryRaw.mockImplementation(async (q: any) =>
        (q.values.find((v: unknown) => Array.isArray(v) && typeof v[0] === 'string' && v[0].startsWith('h')) as string[]).slice(0, 1).map((id) => ({ hit_id: id })),
      );

      const rows = await repository.findNeighborsForMemories(ids, scope);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
      const sizes = prisma.$queryRaw.mock.calls.map(
        (c) => (c[0].values.find((v: unknown) => Array.isArray(v) && typeof v[0] === 'string' && v[0].startsWith('h')) as string[]).length,
      );
      expect(sizes).toEqual([50, 50, 20]);
      expect(rows.map((r: any) => r.hit_id)).toEqual(['h0', 'h50', 'h100']);
    });

    it('binds an empty team set when the caller has no teams (personal only)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findNeighborsForMemories(['h1'], { userId: 'u', tenantId: 'tenant-1', teamIds: [] });

      expect(sqlOf().values).toContainEqual([]);
      expect(sqlOf().sql).toContain('peer.tenant_id = ?');
    });

    it('refuses a caller without an organization before any query (ALY-331 BR-01)', async () => {
      await expect(repository.findNeighborsForMemories(['h1'], { userId: 'u', tenantId: null, teamIds: [] })).rejects.toThrow('organization');
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('findScopedNodes()', () => {
    const userId = 'user-1';
    const visibleTeamIds = ['team-1', 'team-2'];

    const lastQuery = () => {
      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      return {
        sql: sqlObj.sql ?? String(sqlObj),
        values: sqlObj.values ?? [],
      };
    };

    it('scopes nodes by the personal+team union with parameter bindings', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({ userId, tenantId: 'tenant-1', visibleTeamIds, limit: 200 });

      const { sql, values } = lastQuery();
      expect(sql).toContain("scope = 'personal'");
      expect(sql).toContain("scope = 'team'");
      expect(sql).toContain('user_id');
      expect(sql).toContain('team_id = ANY(');
      expect(sql).toContain('archived_at IS NULL');
      // ids travel as bindings, never inlined into the SQL text
      expect(values).toContain(userId);
      expect(values).toContainEqual(['team-1', 'team-2']);
      expect(sql).not.toContain(userId);
      expect(sql).not.toContain('team-1');
      expect(sql).not.toContain('team-2');
    });

    it('binds an empty team set so the team branch matches nothing', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds: [],
        limit: 200,
      });

      const { sql, values } = lastQuery();
      expect(sql).toContain('team_id = ANY(');
      expect(values).toContainEqual([]);
      expect(values).not.toContain(null);
    });

    it('issues a single query regardless of the team count (NFR-01)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds: ['t1', 't2', 't3', 't4', 't5'],
        limit: 200,
      });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('filters by sector list when sectors is non-empty', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        sectors: ['decisions', 'incidents'],
        limit: 200,
      });

      const { sql } = lastQuery();
      expect(sql).toContain('sector = ANY');
    });

    it('omits the sector filter when sectors is absent or empty', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        sectors: [],
        limit: 200,
      });

      const { sql } = lastQuery();
      expect(sql).not.toContain('sector = ANY');
    });

    it('narrows to a single visibility branch when scope is passed', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        scope: 'team',
        limit: 200,
      });

      const { values } = lastQuery();
      expect(values).toContain('team');
    });

    it('computes neighbor_count with the same strength floor as the edges', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        minStrength: 0.5,
        limit: 200,
      });

      const { sql, values } = lastQuery();
      expect(sql).toContain('neighbor_count');
      expect(sql).toContain('strength >=');
      expect(values).toContain(0.5);
    });

    it('counts a neighbor only when the peer endpoint is visible (BR-02/AC-04)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        minStrength: 0.5,
        limit: 200,
      });

      const { sql, values } = lastQuery();
      // .text carries numbered placeholders ($N) mapping to values[N-1]
      const text: string = prisma.$queryRaw.mock.calls[0][0].text;
      const lateral = text
        .slice(text.indexOf('CROSS JOIN LATERAL'), text.indexOf(') nc'))
        .replace(/\s+/g, ' ');
      // never an outer join on the peer: it would keep hidden peers
      expect(lateral).not.toMatch(
        /(LEFT|RIGHT|FULL)\s+(OUTER\s+)?JOIN\s+memories\s+peer/i,
      );
      // inner join of the other endpoint, with the whole grouped
      // personal+visible-team predicate on peer.* in its ON clause
      const peerJoin = lateral.match(
        /FROM memory_relations mr JOIN memories peer ON peer\.id = CASE WHEN mr\.source_id = m\.id THEN mr\.target_id ELSE mr\.source_id END AND \(\(\(peer\.scope = 'personal' AND peer\.user_id = \$(\d+)\) OR \(peer\.scope = 'team' AND peer\.team_id IS NOT NULL AND peer\.team_id = ANY\(\$(\d+)::text\[\]\)\)\)/,
      );
      expect(peerJoin).not.toBeNull();
      // placeholders bind the caller and the visible team set (NFR-02)
      expect(values[Number(peerJoin![1]) - 1]).toBe(userId);
      expect(values[Number(peerJoin![2]) - 1]).toEqual(visibleTeamIds);
      expect(lateral).toContain('mr.strength >=');
      expect(lateral).toContain('mr.invalidated_at IS NULL');
      // an invalidated peer is not counted either (foreign archived and invalidated peers do not inflate the degree)
      expect(lateral).toMatch(/NOT EXISTS[^]*inv\.user_id <> peer\.user_id[^]*END\) IS NULL/);
      expect(lateral).toContain('peer.archived_at IS NULL OR peer.user_id =');
      // team ids stay bound (NFR-02): node + peer predicates bind the set
      expect(
        values.filter(
          (v: unknown) =>
            Array.isArray(v) && v.length === 2 && v[0] === 'team-1',
        ),
      ).toHaveLength(2);
      expect(sql).not.toContain('team-1');
      expect(sql).not.toContain('team-2');
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('adds the tenant clause to nodes and peers when tenantId is given (D-12)', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({ userId, visibleTeamIds, tenantId: 'tenant-1', limit: 5 });

      const { sql, values } = lastQuery();
      expect(sql).toContain('m.tenant_id');
      expect(sql).toContain('peer.tenant_id');
      expect(values.filter((v: unknown) => v === 'tenant-1')).toHaveLength(2);
      expect(sql).not.toContain('tenant-1');
    });

    it('excludes invalidated nodes and edges by default', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({ userId, tenantId: 'tenant-1', visibleTeamIds, limit: 200 });

      const { sql } = lastQuery();
      expect(sql).toContain('invalidated_at IS NULL');
    });

    it('drops the invalidated filters when includeInvalidated=true', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        includeInvalidated: true,
        limit: 200,
      });

      const { sql } = lastQuery();
      expect(sql).not.toContain('invalidated_at IS NULL');
    });

    it('caps by priority then recency with the limit as a binding', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({ userId, tenantId: 'tenant-1', visibleTeamIds, limit: 10 });

      const { sql, values } = lastQuery();
      expect(sql).toContain('ORDER BY');
      expect(sql).toContain('priority_score DESC');
      expect(sql).toContain('created_at DESC');
      expect(sql).toContain('LIMIT');
      expect(values).toContain(10);
    });

    it('returns the raw rows from the query', async () => {
      const row = {
        id: 'm-1',
        title: 'T',
        sector: 'decisions',
        scope: 'personal',
        priority_score: 0.9,
        access_count: 3,
        pinned: false,
        created_at: new Date(),
        neighbor_count: 2n,
      };
      prisma.$queryRaw.mockResolvedValue([row]);

      const result = await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        limit: 200,
      });

      expect(result).toEqual([row]);
    });

    it('uses the transaction client when provided', async () => {
      const tx = { $queryRaw: jest.fn().mockResolvedValue([]) };

      await repository.findScopedNodes(
        { userId, tenantId: 'tenant-1', visibleTeamIds, limit: 200 },
        tx as any,
      );

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('omits the LIMIT clause when limit is not provided', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds: [],
        limit: undefined,
      });

      const { sql } = lastQuery();
      expect(sql).not.toContain('LIMIT');
    });

    it('still applies LIMIT when a caller explicitly passes one', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findScopedNodes({
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds: [],
        limit: 50,
      });

      const { sql, values } = lastQuery();
      expect(sql).toContain('LIMIT');
      expect(values).toContain(50);
    });
  });

  describe('findEdgesInSet()', () => {
    const userId = 'user-1';
    const visibleTeamIds = ['team-1', 'team-2'];

    it('returns [] without hitting Prisma when nodeIds is empty', async () => {
      const result = await repository.findEdgesInSet([], {
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
      });

      expect(result).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('enforces the union scope on BOTH endpoints instead of raw user_id', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findEdgesInSet(['a', 'b'], { userId, tenantId: 'tenant-1', visibleTeamIds });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).toContain('source_id = ANY');
      expect(sql).toContain('target_id = ANY');
      expect(sql).toContain('src.scope');
      expect(sql).toContain('tgt.scope');
      expect(sql).toContain('src.team_id = ANY(');
      expect(sql).toContain('tgt.team_id = ANY(');
      // the visible team set is bound once per endpoint, never inlined
      const values = sqlObj.values ?? [];
      expect(
        values.filter(
          (v: unknown) => Array.isArray(v) && v.join() === 'team-1,team-2',
        ),
      ).toHaveLength(2);
      expect(sql).not.toContain('team-1');
    });

    it('shares the fragment (team + tenant) on both endpoints when tenantId is given', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findEdgesInSet(['a', 'b'], { userId, visibleTeamIds, tenantId: 'tenant-1' });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      expect(sqlObj.sql).toContain('src.tenant_id');
      expect(sqlObj.sql).toContain('tgt.tenant_id');
      expect(sqlObj.sql).toContain('src.team_id IS NOT NULL');
      expect(sqlObj.values.filter((v: unknown) => v === 'tenant-1')).toHaveLength(2);
    });

    it('applies minStrength and the invalidated filter by default', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findEdgesInSet(['a', 'b'], {
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        minStrength: 0.7,
      });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).toContain('strength >=');
      expect(sql).toContain('invalidated_at IS NULL');
      expect(sqlObj.values ?? []).toContain(0.7);
    });

    it('includes invalidated edges when includeInvalidated=true', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findEdgesInSet(['a', 'b'], {
        userId,
        tenantId: 'tenant-1',
        visibleTeamIds,
        includeInvalidated: true,
      });

      const sqlObj = prisma.$queryRaw.mock.calls[0][0];
      const sql = sqlObj.sql ?? String(sqlObj);
      expect(sql).not.toContain('mr.invalidated_at IS NULL');
    });
  });

  describe('foreign archived rows are hidden at every join site (ALY-36.5)', () => {
    const clause = (alias: string) => `${alias}.archived_at IS NULL OR ${alias}.user_id =`;
    const sqlOf = (n = 0): string => prisma.$queryRaw.mock.calls[n][0].sql;

    beforeEach(() => prisma.$queryRaw.mockResolvedValue([]));

    it('findGraph: root and every recursive hop, plus the final join', async () => {
      await repository.findGraph('r', scope, { maxDepth: 2, limit: 10 });
      expect(sqlOf()).toContain(clause('m'));
      expect(sqlOf()).toContain(clause('neighbor'));
    });

    it('findEdges: both endpoints', async () => {
      await repository.findEdges(['a', 'b'], scope);
      expect(sqlOf()).toContain(clause('src'));
      expect(sqlOf()).toContain(clause('tgt'));
    });

    it('findEdgesInSet: both endpoints', async () => {
      await repository.findEdgesInSet(['a', 'b'], { userId: 'u', tenantId: 'tenant-1', visibleTeamIds: ['t'] });
      expect(sqlOf()).toContain(clause('src'));
      expect(sqlOf()).toContain(clause('tgt'));
    });

    it('findDirectRelations: the peer, in both directions', async () => {
      await repository.findDirectRelations('m', scope);
      expect(sqlOf().match(/peer\.archived_at IS NULL OR peer\.user_id =/g)).toHaveLength(2);
    });

    it('findNeighborsForMemories: hit AND peer, in both directions', async () => {
      await repository.findNeighborsForMemories(['h'], scope);
      expect(sqlOf().match(/hit\.archived_at IS NULL OR hit\.user_id =/g)).toHaveLength(2);
      expect(sqlOf().match(/peer\.archived_at IS NULL OR peer\.user_id =/g)).toHaveLength(2);
    });

    it('findScopedNodes: the node and the peer of neighbor_count', async () => {
      await repository.findScopedNodes({ userId: 'u', tenantId: 'tenant-1', visibleTeamIds: ['t'] });
      expect(sqlOf()).toContain(clause('m'));
      expect(sqlOf()).toContain(clause('peer'));
    });

    it('the caller id used by the clause is a bound value, never inlined', async () => {
      await repository.findNeighborsForMemories(['h'], { userId: 'me-secret', tenantId: 'tenant-1', teamIds: [] });
      expect(sqlOf()).not.toContain('me-secret');
      expect(prisma.$queryRaw.mock.calls[0][0].values.filter((v: unknown) => v === 'me-secret')).toHaveLength(8);
    });
  });

  describe('D-13 filter uses the masked expression (ALY-36.5)', () => {
    it('default reads hide a row only when it is REPORTED as invalidated; the raw column filter is gone', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.findScopedNodes({ userId: 'u', tenantId: 'tenant-1', visibleTeamIds: ['t'] });
      const sql: string = prisma.$queryRaw.mock.calls[0][0].sql;
      expect(sql).not.toContain('m.invalidated_at IS NULL');
      expect(sql).not.toContain('peer.invalidated_at IS NULL');
      expect(sql.match(/END\) IS NULL/g)).toHaveLength(2);
    });
  });

  describe('withQueryTimeout()', () => {
    it('wraps the callback in a Prisma $transaction and passes the tx client to it', async () => {
      const cb = jest.fn().mockResolvedValue('ok');

      const result = await repository.withQueryTimeout(cb);

      expect(result).toBe('ok');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledTimes(1);
      // Callback must receive the tx client so its queries pick up
      // the SET LOCAL statement_timeout applied to that connection.
      expect(cb.mock.calls[0][0]).toBeDefined();
      expect(typeof cb.mock.calls[0][0].$executeRawUnsafe).toBe('function');
    });

    it('maps Prisma P2024 timeout into RequestTimeoutException', async () => {
      prisma.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('timeout'), { code: 'P2024' }),
      );

      await expect(repository.withQueryTimeout(jest.fn())).rejects.toThrow(
        'memories.graph_query_timeout',
      );
    });

    it('maps Postgres 57014 cancelation into RequestTimeoutException', async () => {
      prisma.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        }),
      );

      await expect(repository.withQueryTimeout(jest.fn())).rejects.toThrow(
        'memories.graph_query_timeout',
      );
    });

    it('rethrows non-timeout errors as-is', async () => {
      prisma.$transaction.mockRejectedValueOnce(new Error('some other error'));

      await expect(repository.withQueryTimeout(jest.fn())).rejects.toThrow(
        'some other error',
      );
    });
  });
});
