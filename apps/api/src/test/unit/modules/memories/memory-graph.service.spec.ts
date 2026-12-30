import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { MemoryGraphService } from '../../../../modules/memories/memory-graph.service';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository';

const USER_ID = 'user-1';
const ROOT_ID = 'mem-root';
/** Explicit request scope as the controller will thread it. */
const SCOPE = { userId: USER_ID, tenantId: 'tenant-1', teamIds: ['team-1'] };

const sampleNode = (id: string, depth: number) => ({
  id,
  title: `Node ${id}`,
  tags: ['t'],
  priority_score: 0.5,
  sector: id === 'a' ? 'decisions' : 'knowledge',
  created_at: new Date('2026-01-01'),
  invalidated_at: null,
  depth,
});

const sampleEdge = (id: string, source: string, target: string) => ({
  id,
  source_id: source,
  target_id: target,
  relation_type: 'extends',
  strength: 0.8,
  created_by: 'system:llm',
  created_at: new Date('2026-01-01'),
  invalidated_at: null,
});

describe('MemoryGraphService', () => {
  let service: MemoryGraphService;
  let memoriesRepo: Record<string, jest.Mock>;
  let relationsRepo: Record<string, jest.Mock>;

  beforeEach(async () => {
    memoriesRepo = {
      getVisible: jest.fn(),
    };
    relationsRepo = {
      findGraph: jest.fn(),
      findEdges: jest.fn(),
      findScopedNodes: jest.fn(),
      findEdgesInSet: jest.fn(),
      findDirectRelations: jest.fn(),
      // withQueryTimeout invokes the callback with a fake tx so the
      // service's plumbing is exercised without a real Prisma tx.
      withQueryTimeout: jest.fn(
        async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({ __tx: true }),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemoryGraphService,
        { provide: MemoriesRepository, useValue: memoriesRepo },
        { provide: MemoryRelationsRepository, useValue: relationsRepo },
      ],
    }).compile();

    service = module.get<MemoryGraphService>(MemoryGraphService);
  });

  describe('getGraph()', () => {
    it('returns 404 when the root memory is not owned by the user', async () => {
      memoriesRepo.getVisible.mockResolvedValue(null);

      await expect(
        service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(relationsRepo.findGraph).not.toHaveBeenCalled();
    });

    it('reads the root through getVisible with the request scope and allows a visible invalidated root (D-15)', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID, invalidated_at: new Date() });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE);

      expect(memoriesRepo.getVisible).toHaveBeenCalledWith(SCOPE, ROOT_ID, {
        includeInvalidated: true,
      });
      expect(relationsRepo.findGraph).toHaveBeenCalledWith(ROOT_ID, SCOPE, expect.anything(), { __tx: true });
      expect(relationsRepo.findEdges).toHaveBeenCalledWith([], SCOPE, expect.anything(), { __tx: true });
    });

    it('returns a teammate team memory to a member and 404 to an outsider (AC-01)', async () => {
      memoriesRepo.getVisible.mockImplementation(async (scope: any) =>
        scope.teamIds.includes('team-1') ? { id: ROOT_ID, user_id: 'mate' } : null,
      );
      relationsRepo.findGraph.mockResolvedValue({ nodes: [sampleNode(ROOT_ID, 0)], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await expect(
        service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE),
      ).resolves.toEqual(expect.objectContaining({ rootMemoryId: ROOT_ID }));
      await expect(
        service.getGraph(USER_ID, ROOT_ID, {} as any, null, { ...SCOPE, teamIds: ['team-x'] }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('never calls getOwned: mutations keep it, reads use getVisible', async () => {
      memoriesRepo.getOwned = jest.fn();
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);
      relationsRepo.findDirectRelations.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE);
      await service.getRelations(USER_ID, ROOT_ID, {} as any, SCOPE);

      expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
    });

    it('forwards defaulted query params (depth=2, limit=50, includeInvalidated=false) to findGraph', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE);

      expect(relationsRepo.findGraph).toHaveBeenCalledWith(
        ROOT_ID,
        SCOPE,
        {
          maxDepth: 2,
          limit: 50,
          relationTypes: undefined,
          includeInvalidated: false,
          minStrength: 0,
        },
        { __tx: true },
      );
    });

    it('clamps depth to 3 and nodes to 200 for a call from inside the code (ALY-36.17, AC-23)', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, { depth: 5, limit: 5000 } as any, null, SCOPE);

      expect(relationsRepo.findGraph).toHaveBeenCalledWith(
        ROOT_ID,
        SCOPE,
        expect.objectContaining({ maxDepth: 3, limit: 200 }),
        { __tx: true },
      );
    });

    it('passes include_invalidated and relation_types into both findGraph and findEdges', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [sampleNode('a', 0)], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, {
        depth: 3,
        limit: 10,
        relation_types: ['extends'],
        include_invalidated: true,
      } as any, null, SCOPE);

      expect(relationsRepo.findGraph).toHaveBeenCalledWith(
        ROOT_ID,
        SCOPE,
        {
          maxDepth: 3,
          limit: 10,
          relationTypes: ['extends'],
          includeInvalidated: true,
          minStrength: 0,
        },
        { __tx: true },
      );
      expect(relationsRepo.findEdges).toHaveBeenCalledWith(
        ['a'],
        SCOPE,
        { relationTypes: ['extends'], includeInvalidated: true, minStrength: 0 },
        { __tx: true },
      );
    });

    it('forwards min_strength symmetrically to findGraph and findEdges', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [sampleNode('a', 0)], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, { min_strength: 0.75 } as any, null, SCOPE);

      expect(relationsRepo.findGraph).toHaveBeenCalledWith(
        ROOT_ID,
        SCOPE,
        expect.objectContaining({ minStrength: 0.75 }),
        { __tx: true },
      );
      expect(relationsRepo.findEdges).toHaveBeenCalledWith(
        ['a'],
        SCOPE,
        expect.objectContaining({ minStrength: 0.75 }),
        { __tx: true },
      );
    });

    it('wraps findGraph + findEdges in withQueryTimeout so the 408 path is live', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({ nodes: [], maxDepthReached: 0 });
      relationsRepo.findEdges.mockResolvedValue([]);

      await service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE);

      expect(relationsRepo.withQueryTimeout).toHaveBeenCalledTimes(1);
    });

    it('maps snake_case rows into camelCase DTOs and computes stats', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({
        nodes: [sampleNode('r', 0), sampleNode('a', 1), sampleNode('b', 2)],
        maxDepthReached: 2,
      });
      relationsRepo.findEdges.mockResolvedValue([
        sampleEdge('e1', 'r', 'a'),
        sampleEdge('e2', 'a', 'b'),
      ]);

      const result = await service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE);

      expect(result.rootMemoryId).toBe(ROOT_ID);
      expect(result.nodes).toHaveLength(3);
      expect(result.nodes[0]).toEqual(
        expect.objectContaining({ id: 'r', priorityScore: 0.5, depth: 0, sector: 'knowledge' }),
      );
      // every node carries its sector (BR-07)
      expect(result.nodes.map((n) => n.sector)).toEqual(['knowledge', 'decisions', 'knowledge']);
      expect(result.edges[0]).toEqual(
        expect.objectContaining({ sourceId: 'r', targetId: 'a', relationType: 'extends' }),
      );
      expect(result.stats).toEqual({
        totalNodes: 3,
        totalEdges: 2,
        maxDepthReached: 2,
      });
    });

    it('handles an isolated root (no neighbors) — returns [root], empty edges', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findGraph.mockResolvedValue({
        nodes: [sampleNode(ROOT_ID, 0)],
        maxDepthReached: 0,
      });
      relationsRepo.findEdges.mockResolvedValue([]);

      const result = await service.getGraph(USER_ID, ROOT_ID, {} as any, null, SCOPE);

      expect(result.stats).toEqual({ totalNodes: 1, totalEdges: 0, maxDepthReached: 0 });
    });
  });

  describe('getRelations()', () => {
    const EDGE = {
      relation_id: 'rel-1',
      relation_type: 'extends',
      strength: 0.85,
      relation_invalidated_at: null,
      peer_id: 'mem-peer',
      peer_title: 'Peer',
      peer_invalidated_at: null,
    };

    it('returns 404 when ownership check fails', async () => {
      memoriesRepo.getVisible.mockResolvedValue(null);

      await expect(
        service.getRelations(USER_ID, ROOT_ID, {} as any, SCOPE),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(relationsRepo.findDirectRelations).not.toHaveBeenCalled();
    });

    it('authorizes the root with getVisible and filters peers with the request scope (AC-01, AC-05)', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findDirectRelations.mockResolvedValue([]);

      await service.getRelations(USER_ID, ROOT_ID, {} as any, SCOPE);

      expect(memoriesRepo.getVisible).toHaveBeenCalledWith(SCOPE, ROOT_ID, {
        includeInvalidated: true,
      });
      expect(relationsRepo.findDirectRelations).toHaveBeenCalledWith(
        ROOT_ID,
        SCOPE,
        expect.objectContaining({ direction: 'both' }),
      );
    });

    it('splits rows into outgoing/incoming by the direction column', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findDirectRelations.mockResolvedValue([
        { ...EDGE, direction: 'outgoing' },
        { ...EDGE, relation_id: 'rel-2', direction: 'incoming', peer_id: 'mem-other' },
      ]);

      const result = await service.getRelations(USER_ID, ROOT_ID, {} as any, SCOPE);

      expect(result.memoryId).toBe(ROOT_ID);
      expect(result.outgoing).toHaveLength(1);
      expect(result.incoming).toHaveLength(1);
      expect(result.outgoing[0].peer.id).toBe('mem-peer');
      expect(result.incoming[0].peer.id).toBe('mem-other');
    });

    it('passes direction/filters through to findDirectRelations with defaults', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findDirectRelations.mockResolvedValue([]);

      await service.getRelations(USER_ID, ROOT_ID, {
        direction: 'outgoing',
        relation_types: ['supersedes'],
        include_invalidated: true,
      } as any, SCOPE);

      expect(relationsRepo.findDirectRelations).toHaveBeenCalledWith(ROOT_ID, SCOPE, {
        direction: 'outgoing',
        relationTypes: ['supersedes'],
        includeInvalidated: true,
        minStrength: 0,
      });
    });

    it('forwards min_strength to findDirectRelations', async () => {
      memoriesRepo.getVisible.mockResolvedValue({ id: ROOT_ID });
      relationsRepo.findDirectRelations.mockResolvedValue([]);

      await service.getRelations(USER_ID, ROOT_ID, { min_strength: 0.5 } as any, SCOPE);

      expect(relationsRepo.findDirectRelations).toHaveBeenCalledWith(
        ROOT_ID,
        SCOPE,
        expect.objectContaining({ minStrength: 0.5 }),
      );
    });
  });

  describe('getFullGraph()', () => {
    const TEAM_ID = 'team-1';
    const ctx = { userId: USER_ID, visibleTeamIds: [TEAM_ID, 'team-2'], tenantId: 'tenant-1' };

    const scopedNode = (id: string) => ({
      id,
      title: `Node ${id}`,
      sector: 'decisions',
      scope: 'personal',
      priority_score: 0.9,
      access_count: 4,
      pinned: true,
      created_at: new Date('2026-01-01'),
      neighbor_count: 2,
    });

    const scopedEdge = (id: string, source: string, target: string) => ({
      id,
      source_id: source,
      target_id: target,
      relation_type: 'extends',
      strength: 0.8,
    });

    it('threads userId/visibleTeamIds and defaulted filters into findScopedNodes inside the tx', async () => {
      relationsRepo.findScopedNodes.mockResolvedValue([]);
      relationsRepo.findEdgesInSet.mockResolvedValue([]);

      await service.getFullGraph(ctx, {} as any);

      expect(relationsRepo.findScopedNodes).toHaveBeenCalledWith(
        {
          userId: USER_ID,
          tenantId: 'tenant-1',
          visibleTeamIds: [TEAM_ID, 'team-2'],
          sectors: undefined,
          scope: undefined,
          includeInvalidated: false,
          minStrength: 0,
          limit: undefined,
        },
        { __tx: true },
      );
      expect(relationsRepo.withQueryTimeout).toHaveBeenCalledTimes(1);
    });

    it('feeds the node ids into findEdgesInSet with the same scope and filters', async () => {
      relationsRepo.findScopedNodes.mockResolvedValue([
        scopedNode('a'),
        scopedNode('b'),
      ]);
      relationsRepo.findEdgesInSet.mockResolvedValue([]);

      await service.getFullGraph(ctx, {
        min_strength: 0.5,
        include_invalidated: true,
      } as any);

      expect(relationsRepo.findEdgesInSet).toHaveBeenCalledWith(
        ['a', 'b'],
        {
          userId: USER_ID,
          tenantId: 'tenant-1',
          visibleTeamIds: [TEAM_ID, 'team-2'],
          minStrength: 0.5,
          includeInvalidated: true,
        },
        { __tx: true },
      );
    });

    it('does not gate on ownership of any root memory', async () => {
      relationsRepo.findScopedNodes.mockResolvedValue([]);
      relationsRepo.findEdgesInSet.mockResolvedValue([]);

      await service.getFullGraph(ctx, {} as any);

      expect(memoriesRepo.getVisible).not.toHaveBeenCalled();
    });

    it('maps raw rows into the lean camelCase visualization DTOs', async () => {
      relationsRepo.findScopedNodes.mockResolvedValue([scopedNode('a')]);
      relationsRepo.findEdgesInSet.mockResolvedValue([
        scopedEdge('e1', 'a', 'a'),
      ]);

      const result = await service.getFullGraph(ctx, {} as any);

      expect(result.nodes).toEqual([
        {
          id: 'a',
          title: 'Node a',
          sector: 'decisions',
          scope: 'personal',
          importance: 0.9,
          accessCount: 4,
          pinned: true,
          createdAt: new Date('2026-01-01'),
          neighborCount: 2,
        },
      ]);
      expect(result.edges).toEqual([
        { source: 'a', target: 'a', type: 'extends', strength: 0.8 },
      ]);
      expect(result.stats).toEqual({ totalNodes: 1, totalEdges: 1 });
    });

    it('coerces a bigint neighbor_count into a plain number', async () => {
      relationsRepo.findScopedNodes.mockResolvedValue([
        { ...scopedNode('a'), neighbor_count: 3n },
      ]);
      relationsRepo.findEdgesInSet.mockResolvedValue([]);

      const result = await service.getFullGraph(ctx, {} as any);

      expect(result.nodes[0].neighborCount).toBe(3);
    });

    it('returns an empty graph with zeroed stats when nothing is visible (not 404)', async () => {
      relationsRepo.findScopedNodes.mockResolvedValue([]);
      relationsRepo.findEdgesInSet.mockResolvedValue([]);

      const result = await service.getFullGraph(ctx, {} as any);

      expect(result).toEqual({
        nodes: [],
        edges: [],
        stats: { totalNodes: 0, totalEdges: 0 },
      });
    });

    it('includes a node that has zero edges (orphan) in the response', async () => {
      const orphan = {
        id: 'm-orphan',
        title: 'Isolated memory',
        sector: 'knowledge',
        scope: 'personal',
        priority_score: 0.4,
        access_count: 0,
        pinned: false,
        created_at: new Date('2026-01-01'),
        neighbor_count: 0,
      };
      relationsRepo.findScopedNodes.mockResolvedValue([orphan]);
      relationsRepo.findEdgesInSet.mockResolvedValue([]); // no edges anywhere

      const result = await service.getFullGraph(ctx, {} as any);

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0]).toMatchObject({
        id: 'm-orphan',
        neighborCount: 0,
      });
      expect(result.edges).toHaveLength(0);
    });
  });
});
