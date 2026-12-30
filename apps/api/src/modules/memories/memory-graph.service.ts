import { Injectable, NotFoundException } from "@nestjs/common";
import { MemoryVisibilityScope } from "./domain/memory-access.policy.js";
import { clampGraphDepth, clampGraphNodes } from "./domain/limits.js";
import { MemoriesRepository } from "./infrastructure/memories.repository.js";
import {
  MemoryRelationsRepository,
} from "./infrastructure/memory-relations.repository.js";
import {
  FullGraphEdgeDto,
  FullGraphNodeDto,
  FullGraphQueryDto,
  FullGraphResponseDto,
  GraphEdgeDto,
  GraphNodeDto,
  GraphQueryDto,
  GraphResponseDto,
  RelationEdgeDto,
  RelationsQueryDto,
  RelationsResponseDto,
} from "./dto/graph.dto.js";

/**
 * Orchestrator for the graph endpoints. Sits on top of the repos and
 * turns raw rows into the camelCase DTO shapes returned by the API.
 *
 * Access control (ALY-36): these are READ paths. The root is authorised with
 * memoriesRepo.getVisible() (own personal OR team memory of a visible team,
 * same tenant; a visible invalidated root is allowed, D-15), and every query
 * below applies the same shared visibility fragment to each hop and to both
 * endpoints of each edge, so invisible peers are omitted and never counted
 * in degrees or relation counts. Missing-or-unauthorized cases return 404
 * (never 403). Mutations keep getOwned and never use this service.
 *
 * Archived rule: every hop, peer and edge endpoint hides ANOTHER
 * author's archived row (the caller's own archived rows stay), the same rule
 * as stats and the list orphan test. Degree vs displayed edges: they agree
 * for invalidated peers and foreign archived peers. The caller's OWN archived
 * peers still count in the degree and show in graph, relations and
 * neighbours (GET /:id answers 404 for them, accepted), while the full graph
 * drops archived nodes, so a full-graph degree can exceed its displayed
 * edges. It differs from the stats orphan rule only for invalidated peers,
 * because stats judges peers with includeInvalidated=true.
 */
@Injectable()
export class MemoryGraphService {
  constructor(
    private readonly memoriesRepo: MemoriesRepository,
    private readonly relationsRepo: MemoryRelationsRepository,
  ) {}

  /**
   * `scope` is REQUIRED: the request visibility scope (caller, tenant,
   * visible teams). There is no tenant-off fallback.
   * `_activeTeamId` is kept for the controller signature and is unused.
   */
  async getGraph(
    userId: string,
    rootId: string,
    query: GraphQueryDto,
    _activeTeamId: string | null,
    scope: MemoryVisibilityScope,
  ): Promise<GraphResponseDto> {
    const visibility = scope;
    await this.assertVisible(visibility, rootId);

    // The DTO answers 400 over the caps; clamped here for in-code callers (AC-23).
    const depth = clampGraphDepth(query.depth ?? 2);
    const limit = clampGraphNodes(query.limit ?? 50);
    const includeInvalidated = query.include_invalidated ?? false;
    const relationTypes = query.relation_types;
    const minStrength = query.min_strength ?? 0;

    // Run findGraph + findEdges inside the same transaction so the
    // 5s statement_timeout set on tx actually covers both. If any
    // query exceeds the cap Postgres cancels and the repo translates
    // the error into a 408 RequestTimeoutException.
    const { nodes, maxDepthReached, edges } =
      await this.relationsRepo.withQueryTimeout(async (tx) => {
        const graph = await this.relationsRepo.findGraph(
          rootId,
          visibility,
          {
            maxDepth: depth,
            limit,
            relationTypes,
            includeInvalidated,
            minStrength,
          },
          tx,
        );
        const nodeIds = graph.nodes.map((n) => n.id);
        const edgeRows = await this.relationsRepo.findEdges(
          nodeIds,
          visibility,
          { relationTypes, includeInvalidated, minStrength },
          tx,
        );
        return {
          nodes: graph.nodes,
          maxDepthReached: graph.maxDepthReached,
          edges: edgeRows,
        };
      });

    const nodeDtos: GraphNodeDto[] = nodes.map((n) => ({
      id: n.id,
      title: n.title,
      tags: n.tags,
      priorityScore: n.priority_score,
      sector: n.sector,
      createdAt: n.created_at,
      invalidatedAt: n.invalidated_at,
      depth: Number(n.depth),
    }));

    const edgeDtos: GraphEdgeDto[] = edges.map((e) => ({
      id: e.id,
      sourceId: e.source_id,
      targetId: e.target_id,
      relationType: e.relation_type,
      strength: e.strength,
      createdBy: e.created_by,
      createdAt: e.created_at,
      invalidatedAt: e.invalidated_at,
    }));

    return {
      rootMemoryId: rootId,
      nodes: nodeDtos,
      edges: edgeDtos,
      stats: {
        totalNodes: nodeDtos.length,
        totalEdges: edgeDtos.length,
        maxDepthReached,
      },
    };
  }

  /**
   * The FULL graph visible to the caller — every memory in the
   * personal + visible-team union plus the edges between them
   * (TEMA-2012). No root and no ownership gate: visibility is the
   * union predicate itself, applied in the repository. An empty
   * scope yields an empty graph, never 404.
   */
  async getFullGraph(
    ctx: {
      userId: string;
      visibleTeamIds: readonly string[];
      tenantId: string | null;
    },
    query: FullGraphQueryDto,
  ): Promise<FullGraphResponseDto> {
    const includeInvalidated = query.include_invalidated ?? false;
    const minStrength = query.min_strength ?? 0;

    const { nodes, edges } = await this.relationsRepo.withQueryTimeout(
      async (tx) => {
        const nodeRows = await this.relationsRepo.findScopedNodes(
          {
            userId: ctx.userId,
            tenantId: ctx.tenantId,
            visibleTeamIds: ctx.visibleTeamIds,
            sectors: query.sectors,
            scope: query.scope,
            includeInvalidated,
            minStrength,
            limit: query.limit,
          },
          tx,
        );
        const edgeRows = await this.relationsRepo.findEdgesInSet(
          nodeRows.map((n) => n.id),
          {
            userId: ctx.userId,
            tenantId: ctx.tenantId,
            visibleTeamIds: ctx.visibleTeamIds,
            minStrength,
            includeInvalidated,
          },
          tx,
        );
        return { nodes: nodeRows, edges: edgeRows };
      },
    );

    const nodeDtos: FullGraphNodeDto[] = nodes.map((n) => ({
      id: n.id,
      title: n.title,
      sector: n.sector,
      scope: n.scope,
      importance: n.priority_score,
      accessCount: n.access_count,
      pinned: n.pinned,
      createdAt: n.created_at,
      // count(*) may surface as BigInt depending on the driver path.
      neighborCount: Number(n.neighbor_count),
    }));

    const edgeDtos: FullGraphEdgeDto[] = edges.map((e) => ({
      source: e.source_id,
      target: e.target_id,
      type: e.relation_type,
      strength: e.strength,
    }));

    return {
      nodes: nodeDtos,
      edges: edgeDtos,
      stats: {
        totalNodes: nodeDtos.length,
        totalEdges: edgeDtos.length,
      },
    };
  }

  async getRelations(
    userId: string,
    memoryId: string,
    query: RelationsQueryDto,
    scope: MemoryVisibilityScope,
  ): Promise<RelationsResponseDto> {
    const visibility = scope;
    await this.assertVisible(visibility, memoryId);

    const rows = await this.relationsRepo.findDirectRelations(
      memoryId,
      visibility,
      {
        direction: query.direction ?? "both",
        relationTypes: query.relation_types,
        includeInvalidated: query.include_invalidated ?? false,
        minStrength: query.min_strength ?? 0,
      },
    );

    const outgoing: RelationEdgeDto[] = [];
    const incoming: RelationEdgeDto[] = [];

    for (const row of rows) {
      const edge: RelationEdgeDto = {
        relationId: row.relation_id,
        relationType: row.relation_type,
        strength: row.strength,
        invalidatedAt: row.relation_invalidated_at,
        peer: {
          id: row.peer_id,
          title: row.peer_title,
          invalidatedAt: row.peer_invalidated_at,
        },
      };
      if (row.direction === "outgoing") {
        outgoing.push(edge);
      } else {
        incoming.push(edge);
      }
    }

    return { memoryId, outgoing, incoming };
  }

  private async assertVisible(scope: MemoryVisibilityScope, memoryId: string) {
    const memory = await this.memoriesRepo.getVisible(scope, memoryId, {
      includeInvalidated: true,
    });
    if (!memory) {
      throw new NotFoundException("memories.not_found");
    }
  }
}
