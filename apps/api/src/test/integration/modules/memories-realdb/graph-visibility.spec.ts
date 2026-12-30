import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import {
  MemoryAccessPolicy,
  MemoryVisibilityScope,
} from '../../../../modules/memories/domain/memory-access.policy.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { MemoryGraphService } from '../../../../modules/memories/memory-graph.service.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-36.5 (AC-01, AC-05, BR-01, D-13, D-15): graph, relations, neighbours and the full graph
 * only ever return what the shared visibility predicate lets the caller see, on every hop and
 * on both peers of each edge. CI-only (skips without OAUTH_DATABASE_URL).
 *
 * Archived rule: a hop, peer, endpoint or hit that is ANOTHER author's archived row is
 * hidden everywhere (tArchived); the caller's own archived row (tOwnArchived) stays visible as a
 * peer and counts in the degree, but is never a node of the full graph (node lists drop every
 * archived row). D-13: default reads hide a row only when it is REPORTED as
 * invalidated, so a cross-author supersede (tOwnOld) neither hides nor flags it.
 */
describeMemoryDb('graph visibility (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let service: MemoryGraphService;
  let memoriesRepo: MemoriesRepository;
  let relationsRepo: MemoryRelationsRepository;
  const policy = new MemoryAccessPolicy();
  const ids: Record<string, string> = {};
  let scope: MemoryVisibilityScope;
  let outsiderScope: MemoryVisibilityScope;
  let leaverScope: MemoryVisibilityScope;

  const insert = async (label: string, row: Omit<Parameters<typeof insertMemoryRow>[1], 'content'>) => {
    ids[label] = await insertMemoryRow(ctx, { content: `c ${label}`, title: label, ...row });
  };
  const edge = (from: string, to: string, type = 'extends') =>
    ctx.prisma.memoryRelation.create({
      data: { source_id: ids[from], target_id: ids[to], relation_type: type, strength: 0.8, created_by: 'test' },
    });
  const labelOf = (id: string) => Object.keys(ids).find((k) => ids[k] === id) ?? id;
  const labels = (rows: Array<{ id: string }>) => rows.map((r) => labelOf(r.id)).sort();
  const peerLabels = (edges: Array<{ peer: { id: string } }>) => edges.map((e) => labelOf(e.peer.id)).sort();

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['me', 'mate', 'leaver', 'outsider'],
      teams: ['t1', 't2'],
      memberships: [
        { user: 'me', team: 't1', role: TeamRole.member },
        { user: 'mate', team: 't1', role: TeamRole.member },
        { user: 'outsider', team: 't2', role: TeamRole.member },
      ],
    });
    const { me, mate, leaver, outsider } = seed.users;
    const { t1, t2 } = seed.teams;
    const gone = new Date('2026-03-02T00:00:00Z');

    await insert('pOwn', { user_id: me, sector: 'patterns' });
    await insert('pOther', { user_id: mate });
    await insert('tVis', { user_id: mate, scope: 'team', team_id: t1, sector: 'decisions' });
    await insert('tFar', { user_id: mate, scope: 'team', team_id: t1 });
    await insert('tOwnVis', { user_id: me, scope: 'team', team_id: t1 });
    await insert('tOtherTeam', { user_id: outsider, scope: 'team', team_id: t2, sector: 'plans' });
    await insert('tNull', { user_id: mate, scope: 'team', team_id: null });
    await insert('tLeft', { user_id: leaver, scope: 'team', team_id: t1, sector: 'incidents' });
    await insert('tInval', { user_id: mate, scope: 'team', team_id: t1, invalidated_at: gone });
    await insert('tArchived', { user_id: mate, scope: 'team', team_id: t1, archived_at: gone });
    await insert('tOwnArchived', { user_id: me, scope: 'team', team_id: t1, archived_at: gone });
    await insert('tForeign', { user_id: mate, scope: 'team', team_id: t1 });
    await ctx.prisma.$executeRaw`UPDATE memories SET tenant_id = ${randomUUID()} WHERE id = ${ids.tForeign}`;
    // D-13: invalidated by tVis (author: mate). The target of the first is `me`'s, so a non-author invalidation.
    await insert('tOwnOld', { user_id: me, scope: 'team', team_id: t1, invalidated_at: gone, invalidated_by: ids.tVis });
    await insert('tMateOld', { user_id: mate, scope: 'team', team_id: t1, invalidated_at: gone, invalidated_by: ids.tVis });
    // Invalidated by the SAME author's personal memory, which the caller cannot see
    await insert('tSelfOld', { user_id: mate, scope: 'team', team_id: t1, invalidated_at: gone, invalidated_by: ids.pOther });
    // Dangling invalidator: invalidated_by has no FK and delete is a hard delete, so a really
    // invalidated row must still read as invalidated when its invalidator is gone.
    await insert('tDangling', { user_id: mate, scope: 'team', team_id: t1, invalidated_at: gone, invalidated_by: randomUUID() });

    await edge('pOwn', 'tVis'); // visible both ways
    await edge('tVis', 'tLeft');
    await edge('tVis', 'tArchived');
    await edge('tVis', 'tOwnArchived');
    await edge('tVis', 'tSelfOld', 'supersedes');
    await edge('tVis', 'tOtherTeam'); // peer of another team
    await edge('tOtherTeam', 'tFar'); // tFar is reachable ONLY through an invisible node
    await edge('tForeign', 'tVis'); // incoming from another tenant
    await edge('tNull', 'tVis'); // incoming from a NULL-team row
    await edge('tVis', 'tInval');
    await edge('tVis', 'tDangling');
    await edge('tVis', 'tOwnOld', 'supersedes');
    await edge('tVis', 'tMateOld', 'supersedes');
    await edge('tOwnVis', 'pOther'); // personal row of someone else

    scope = { userId: me, tenantId: seed.tenantId, teamIds: [t1] };
    leaverScope = { userId: leaver, tenantId: seed.tenantId, teamIds: [] };
    outsiderScope = { userId: outsider, tenantId: seed.tenantId, teamIds: [t2] };
    const prisma = ctx.prisma as unknown as PrismaService;
    memoriesRepo = new MemoriesRepository(prisma);
    relationsRepo = new MemoryRelationsRepository(prisma);
    service = new MemoryGraphService(memoriesRepo, relationsRepo);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('GET /:id/graph returns a teammate team memory to a member and omits invisible nodes, edges and paths (AC-01, AC-05)', async () => {
    const res = await service.getGraph(scope.userId, ids.tVis, { depth: 3, limit: 200 } as any, null, scope);

    expect(res.rootMemoryId).toBe(ids.tVis);
    // tFar is visible but only reachable through tOtherTeam: not traversed. The mate's tArchived
    // is gone; the caller's own archived row stays; tOwnOld (cross-author supersede) is not hidden.
    expect(labels(res.nodes)).toEqual(['pOwn', 'tLeft', 'tOwnArchived', 'tOwnOld', 'tVis']);
    expect(res.nodes.find((n) => n.id === ids.tOwnOld)?.invalidatedAt).toBeNull();
    expect(res.edges.map((e) => `${labelOf(e.sourceId)}>${labelOf(e.targetId)}`).sort()).toEqual([
      'pOwn>tVis',
      'tVis>tLeft',
      'tVis>tOwnArchived',
      'tVis>tOwnOld',
    ]);
    const rows = await ctx.prisma.memory.findMany({
      where: { id: { in: res.nodes.map((n) => n.id) } },
      select: {
        id: true, user_id: true, scope: true, team_id: true, tenant_id: true,
        invalidated_at: true, archived_at: true,
      },
    });
    // tOwnOld is deliberately returned although invalidated_at is set (cross-author supersede),
    // so the policy is asked with includeInvalidated; foreign archived rows must still be absent.
    for (const row of rows) {
      expect(policy.canRead(scope, row, { includeInvalidated: true, hideForeignArchived: true })).toBe(true);
    }
  });

  it('ALY-126 AC-09: every lens node carries its sector and an invisible neighbour never appears', async () => {
    const res = await service.getGraph(scope.userId, ids.tVis, { depth: 3, limit: 200 } as any, null, scope);

    expect(res.nodes.length).toBeGreaterThan(1);
    for (const node of res.nodes) {
      expect(typeof node.sector).toBe('string');
      expect(node.sector.length).toBeGreaterThan(0);
    }
    const sectorOf = new Map(res.nodes.map((n) => [labelOf(n.id), n.sector]));
    expect(sectorOf.get('tVis')).toBe('decisions');
    expect(sectorOf.get('pOwn')).toBe('patterns');
    expect(sectorOf.get('tLeft')).toBe('incidents');
    expect(sectorOf.get('tOwnArchived')).toBe('knowledge'); // a node inserted without sector keeps the column default

    // tVis has edges to all of these, yet the caller cannot see them: never a node, never an edge end.
    const invisible = ['tOtherTeam', 'tForeign', 'tNull', 'tArchived', 'tInval', 'tSelfOld', 'tMateOld', 'tDangling'];
    const nodeLabels = labels(res.nodes);
    const edgeEnds = res.edges.flatMap((e) => [labelOf(e.sourceId), labelOf(e.targetId)]);
    for (const label of invisible) {
      expect(nodeLabels).not.toContain(label);
      expect(edgeEnds).not.toContain(label);
    }
    // The invisible neighbour's sector ('plans') is not leaked through any node.
    expect(res.nodes.some((n) => n.id === ids.tOtherTeam)).toBe(false);
  });

  it('an outsider gets the 404-equivalent for the same root (graph and relations)', async () => {
    expect(await memoriesRepo.getVisible(outsiderScope, ids.tVis, { includeInvalidated: true })).toBeNull();
    await expect(
      service.getGraph(outsiderScope.userId, ids.tVis, {} as any, null, outsiderScope),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.getRelations(outsiderScope.userId, ids.tVis, {} as any, outsiderScope),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a path THROUGH an invisible node is not walked, but the far node is a root of its own for members', async () => {
    const fromFar = await service.getGraph(scope.userId, ids.tFar, { depth: 3 } as any, null, scope);
    expect(labels(fromFar.nodes)).toEqual(['tFar']);
    expect(fromFar.edges).toEqual([]);
  });

  it('a visible invalidated root is allowed (D-15); includeInvalidated shows invalidated hops', async () => {
    const root = await service.getGraph(scope.userId, ids.tMateOld, { include_invalidated: true } as any, null, scope);
    expect(labels(root.nodes)).toContain('tMateOld');

    const all = await service.getGraph(
      scope.userId,
      ids.tVis,
      { depth: 2, limit: 200, include_invalidated: true } as any,
      null,
      scope,
    );
    expect(labels(all.nodes)).toEqual(
      ['pOwn', 'tDangling', 'tInval', 'tLeft', 'tMateOld', 'tOwnArchived', 'tOwnOld', 'tSelfOld', 'tVis'].sort(),
    );
    expect(all.nodes.find((n) => n.id === ids.tOwnOld)?.invalidatedAt).toBeNull(); // non-author supersede
  });

  it('GET /:id/relations lists only visible peers, both directions (AC-05)', async () => {
    const res = await service.getRelations(scope.userId, ids.tVis, {} as any, scope);

    // never tArchived (mate's), tOtherTeam, tForeign, tNull, tInval, tMateOld, tSelfOld
    expect(peerLabels(res.outgoing)).toEqual(['tLeft', 'tOwnArchived', 'tOwnOld']);
    expect(peerLabels(res.incoming)).toEqual(['pOwn']);
  });

  it('D-13: a supersedes edge from a non-author is never reported as invalidation of the target', async () => {
    const res = await service.getRelations(
      scope.userId,
      ids.tVis,
      { direction: 'outgoing', include_invalidated: true } as any,
      scope,
    );
    const byLabel = new Map(res.outgoing.map((e) => [labelOf(e.peer.id), e.peer.invalidatedAt]));

    expect(peerLabels(res.outgoing)).toEqual([
      'tDangling',
      'tInval',
      'tLeft',
      'tMateOld',
      'tOwnArchived',
      'tOwnOld',
      'tSelfOld',
    ]);
    // The same author's invalidator need not be visible to the caller
    expect(byLabel.get('tSelfOld')).toBeInstanceOf(Date);
    // invalidated_by = tVis, author mate: the target of tMateOld is mate's (author) -> reported
    expect(byLabel.get('tMateOld')).toBeInstanceOf(Date);
    // the target of tOwnOld belongs to `me`, not to the superseding author -> not reported
    expect(byLabel.get('tOwnOld')).toBeNull();
    // legacy invalidation without invalidated_by is still reported
    expect(byLabel.get('tInval')).toBeInstanceOf(Date);
    // a deleted/missing invalidator is not a confirmed cross-author one: still reported
    expect(byLabel.get('tDangling')).toBeInstanceOf(Date);
  });

  it('a dangling invalidated_by reads as invalidated: hidden by default, shown with include_invalidated', async () => {
    const dflt = await service.getRelations(scope.userId, ids.tVis, {} as any, scope);
    expect(peerLabels(dflt.outgoing)).not.toContain('tDangling');
    const full = await service.getFullGraph(
      { userId: scope.userId, visibleTeamIds: scope.teamIds, tenantId: scope.tenantId },
      { limit: 200 } as any,
    );
    expect(labels(full.nodes)).not.toContain('tDangling');
    const optIn = await service.getFullGraph(
      { userId: scope.userId, visibleTeamIds: scope.teamIds, tenantId: scope.tenantId },
      { limit: 200, include_invalidated: true } as any,
    );
    expect(labels(optIn.nodes)).toContain('tDangling');
  });

  it('stats total/archived never count another author\'s archived team row', async () => {
    const stats = await memoriesRepo.getStats(scope.userId, scope.teamIds, scope.tenantId);
    // visible incl. invalidated, minus the mate's tArchived: pOwn tVis tFar tOwnVis tLeft tInval
    // tOwnArchived tOwnOld tMateOld tSelfOld tDangling
    expect(stats.total).toBe(11);
    expect(stats.archived).toBe(1); // only the caller's own tOwnArchived
    expect(stats.active).toBe(5); // pOwn tVis tFar tOwnVis tLeft
  });

  it('neighbours (include_relations / enrichment) authorize hit and peer, in both directions', async () => {
    const rows = await relationsRepo.findNeighborsForMemories(
      [ids.tVis, ids.tOwnVis, ids.tOtherTeam, ids.tNull, ids.tArchived, ids.tOwnArchived],
      scope,
    );
    const pairs = rows.map((r) => `${labelOf(r.hit_id)}>${labelOf(r.peer_id)}:${r.direction}`).sort();

    // the mate's archived hit and every invisible hit return nothing; the own archived hit works
    expect(pairs).toEqual([
      'tOwnArchived>tVis:incoming',
      'tVis>pOwn:incoming',
      'tVis>tLeft:outgoing',
      'tVis>tOwnArchived:outgoing',
      'tVis>tOwnOld:outgoing',
    ]);
  });

  it('GET /graph (full graph) lists visible nodes and counts only visible peers in the degree', async () => {
    const res = await service.getFullGraph(
      { userId: scope.userId, visibleTeamIds: scope.teamIds, tenantId: scope.tenantId },
      { limit: 200 } as any,
    );
    const degree = new Map(res.nodes.map((n) => [labelOf(n.id), n.neighborCount]));

    expect([...degree.keys()].sort()).toEqual(['pOwn', 'tFar', 'tLeft', 'tOwnOld', 'tOwnVis', 'tVis']);
    // pOwn, tLeft, tOwnOld and the caller's OWN archived peer; never the mate's tArchived, tOtherTeam,
    // tForeign, tNull, tInval, tMateOld or tSelfOld
    expect(degree.get('tVis')).toBe(4);
    expect(degree.get('tOwnOld')).toBe(1);
    expect(degree.get('tFar')).toBe(0);
    expect(degree.get('tOwnVis')).toBe(0);
    expect(res.edges.map((e) => `${labelOf(e.source)}>${labelOf(e.target)}`).sort()).toEqual([
      'pOwn>tVis',
      'tVis>tLeft',
      'tVis>tOwnOld',
    ]);
  });

  it('getVisible equals MemoryAccessPolicy.canRead row by row, and graph nodes obey the policy', async () => {
    const all = await ctx.prisma.memory.findMany({
      where: { user_id: { in: Object.values(seed.users) } },
      select: {
        id: true, user_id: true, scope: true, team_id: true, tenant_id: true,
        invalidated_at: true, archived_at: true,
      },
    });
    for (const row of all) {
      const root = await memoriesRepo.getVisible(scope, row.id, { includeInvalidated: true });
      // getVisible drops every archived row, its own included
      expect(root !== null).toBe(policy.canRead(scope, row, { includeInvalidated: true }) && row.archived_at === null);
    }
    const graph = await service.getGraph(scope.userId, ids.tVis, { depth: 3, limit: 200, include_invalidated: true } as any, null, scope);
    for (const node of graph.nodes) {
      const row = all.find((r) => r.id === node.id)!;
      expect(policy.canRead(scope, row, { includeInvalidated: true, hideForeignArchived: true })).toBe(true);
    }
  });

  it('the leaver as caller cannot read the own team row of a team they left; a NULL-team root is a 404', async () => {
    expect(await memoriesRepo.getVisible(leaverScope, ids.tLeft, { includeInvalidated: true })).toBeNull();
    await expect(
      service.getGraph(leaverScope.userId, ids.tLeft, {} as any, null, leaverScope),
    ).rejects.toBeInstanceOf(NotFoundException);
    // tNull: NULL team_id, never visible to a member
    expect(await memoriesRepo.getVisible(scope, ids.tNull, { includeInvalidated: true })).toBeNull();
    await expect(
      service.getRelations(scope.userId, ids.tNull, {} as any, scope),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
