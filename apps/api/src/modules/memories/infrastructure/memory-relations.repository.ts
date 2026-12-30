import { Injectable, Logger, RequestTimeoutException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import {
  MemoryVisibilityScope,
  buildVisibilityFragment,
  requireOrganization,
} from "../domain/memory-access.policy.js";
import {
  ALLOWED_NON_OWNED_RELATIONS,
  MEMORY_HYDRATION_BATCH_MAX,
  RELATION_CAP_PER_SAVE,
  chunk,
  clampGraphDepth,
  clampGraphNodes,
} from "../domain/limits.js";
import type { MemoryRelationType } from "../dto/save-memory.dto.js";

/**
 * The shared visibility fragment (ALY-36) for `alias`, from a request scope.
 * Every join site of this repository (root, hop, peer, edge endpoint, hit)
 * also hides ANOTHER author's archived row (hideForeignArchived); the
 * caller's own archived rows stay visible.
 */
function visibleRaw(
  scope: MemoryVisibilityScope,
  alias: string,
  includeInvalidated: boolean,
): Prisma.Sql {
  return buildVisibilityFragment(
    scope.userId,
    scope.teamIds,
    scope.tenantId,
    alias,
    { includeInvalidated, hideForeignArchived: true },
  );
}

/**
 * D-13: only a CONFIRMED cross-author invalidator masks an invalidation. The
 * invalidation is reported when invalidated_by is NULL (legacy) or when no
 * memory by ANOTHER author with that id exists, so a deleted or missing
 * invalidator (invalidated_by has no FK; delete is a hard delete) still reads
 * as invalidated. The invalidator need not be visible to the caller: only its
 * user_id is compared. A `supersedes` edge written by a teammate
 * against someone else's memory is therefore never treated as invalidation.
 */
// Same rule as SAFE_ALIAS in domain/memory-access.policy.ts (not exported there): a SQL alias is an
// identifier, never data, because it goes through Prisma.raw.
const SAFE_ALIAS = /^[a-z_][a-z0-9_]*$/;
export function assertSafeAlias(alias: string): void {
  if (!SAFE_ALIAS.test(alias)) {
    throw new Error("invalid sql alias");
  }
}

function reportedInvalidatedAt(alias: string): Prisma.Sql {
  assertSafeAlias(alias);
  const a = Prisma.raw(alias);
  return Prisma.sql`CASE WHEN ${a}.invalidated_at IS NOT NULL AND (${a}.invalidated_by IS NULL OR NOT EXISTS (SELECT 1 FROM memories inv WHERE inv.id = ${a}.invalidated_by AND inv.user_id <> ${a}.user_id)) THEN ${a}.invalidated_at END`;
}

/**
 * Visibility for a read of graph/relations/neighbours/full graph.
 * The raw invalidated_at filter of the shared fragment is NOT used here:
 * default reads hide a row only when it is REPORTED as invalidated (the same
 * masked expression as reportedInvalidatedAt), so a non-author supersede
 * neither hides nor flags a teammate's memory. The predicate-level
 * invalidated filter used by search, list and stats stays raw; ALY-36.9
 * settles that at the predicate itself.
 */
function visible(
  scope: MemoryVisibilityScope,
  alias: string,
  includeInvalidated: boolean,
): Prisma.Sql {
  const base = visibleRaw(scope, alias, true);
  return includeInvalidated
    ? base
    : Prisma.sql`${base} AND (${reportedInvalidatedAt(alias)}) IS NULL`;
}

export interface CreateMemoryRelationInput {
  source_id: string;
  target_id: string;
  /** The DTO enum itself (ALY-36.9): the write has no second copy of it. */
  relation_type: MemoryRelationType;
  strength: number;
  created_by: string;
}

export interface FindRelationsOptions {
  includeInvalidated?: boolean;
}

export interface GraphNodeRaw {
  id: string;
  title: string | null;
  tags: string[];
  priority_score: number;
  sector: string;
  created_at: Date;
  invalidated_at: Date | null;
  depth: number;
}

export interface GraphEdgeRaw {
  id: string;
  source_id: string;
  target_id: string;
  relation_type: string;
  strength: number;
  created_by: string;
  created_at: Date;
  invalidated_at: Date | null;
}

export interface FindGraphOptions {
  maxDepth: number;
  limit: number;
  relationTypes?: string[];
  includeInvalidated?: boolean;
  minStrength?: number;
}

export interface FindGraphResult {
  nodes: GraphNodeRaw[];
  maxDepthReached: number;
}

export interface FindDirectRelationsOptions {
  direction?: "outgoing" | "incoming" | "both";
  relationTypes?: string[];
  includeInvalidated?: boolean;
  minStrength?: number;
}

export interface DirectRelationRaw {
  relation_id: string;
  relation_type: string;
  strength: number;
  relation_invalidated_at: Date | null;
  direction: "outgoing" | "incoming";
  peer_id: string;
  peer_title: string | null;
  peer_invalidated_at: Date | null;
}

export interface BatchNeighborRaw {
  hit_id: string;
  relation_id: string;
  relation_type: string;
  strength: number;
  direction: "outgoing" | "incoming";
  peer_id: string;
  peer_title: string | null;
}

export interface FindScopedNodesOptions {
  userId: string;
  /** Organization of the credential (D-12); empty is refused. */
  tenantId: string | null;
  /** Visible team set (ALY-24 BR-01); empty = personal only. */
  visibleTeamIds: readonly string[];
  sectors?: string[];
  scope?: "personal" | "team";
  includeInvalidated?: boolean;
  minStrength?: number;
  limit?: number;
}

export interface ScopedNodeRaw {
  id: string;
  title: string | null;
  sector: string;
  scope: string;
  priority_score: number;
  access_count: number;
  pinned: boolean;
  created_at: Date;
  neighbor_count: number;
}

export interface FindEdgesInSetOptions {
  userId: string;
  /** Organization of the credential (D-12); empty is refused. */
  tenantId: string | null;
  /** Visible team set (ALY-24 BR-01); empty = personal only. */
  visibleTeamIds: readonly string[];
  minStrength?: number;
  includeInvalidated?: boolean;
}

export interface ScopedEdgeRaw {
  id: string;
  source_id: string;
  target_id: string;
  relation_type: string;
  strength: number;
}

const GRAPH_STATEMENT_TIMEOUT_MS = 5000;

@Injectable()
export class MemoryRelationsRepository {
  private readonly logger = new Logger(MemoryRelationsRepository.name);

  constructor(private readonly prisma: PrismaService) {}

  /** One edge; same guard as {@link createMany}. */
  create(
    actorUserId: string,
    tenantId: string | null,
    input: CreateMemoryRelationInput,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    return this.createMany(actorUserId, tenantId, [input], tx);
  }

  /**
   * Relation write with the authorship guard in the repository (ALY-36.9,
   * AC-07/AC-34, D-13):
   *   - the SOURCE of every edge must be a memory the actor owns in the
   *     organization of the credential (the lookup below); otherwise the edge
   *     is dropped;
   *   - an edge toward a target the actor does NOT own is written only when
   *     its type is in ALLOWED_NON_OWNED_RELATIONS, and at most
   *     RELATION_CAP_PER_SAVE of them per call; the rest are dropped;
   *   - a target that does not exist is dropped.
   * Dropped edges are only counted in the log (ids/counts, never content).
   * Memory ownership never changes, so the lookup and the insert need no
   * lock; run both on the same `tx` when atomicity with another write matters.
   *
   * @returns the number of edges actually inserted.
   */
  async createMany(
    actorUserId: string,
    tenantId: string | null,
    inputs: CreateMemoryRelationInput[],
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    if (inputs.length === 0) {
      return 0;
    }
    const organization = requireOrganization(tenantId);
    const client = tx ?? this.prisma;
    const ids = Array.from(
      new Set(inputs.flatMap((i) => [i.source_id, i.target_id])),
    );
    const ownedRows = await client.memory.findMany({
      where: { id: { in: ids }, user_id: actorUserId, tenant_id: organization },
      select: { id: true },
    });
    const owned = new Set(ownedRows.map((r) => r.id));

    const withOwnedSource = inputs.filter((i) => owned.has(i.source_id));
    const foreignTargetIds = Array.from(
      new Set(
        withOwnedSource
          .map((i) => i.target_id)
          .filter((id) => !owned.has(id)),
      ),
    );
    const existingForeign = new Set<string>();
    if (foreignTargetIds.length > 0) {
      // Defence in depth (ALY-36.21, hand-off from ALY-36.9): an edge toward a
      // row someone else owns needs a target that could be visible to the
      // actor at all: team scope (another user's personal row never is), not
      // invalidated, in the credential's organization. The caller's team set is not known
      // here, so this is the bound subset of buildVisibilityFragment that does
      // not need it; callers only offer candidates the search already scoped.
      const rows = await client.memory.findMany({
        where: {
          id: { in: foreignTargetIds },
          scope: "team",
          invalidated_at: null,
          tenant_id: organization,
        },
        select: { id: true },
      });
      for (const r of rows) existingForeign.add(r.id);
    }

    const allowed: readonly string[] = ALLOWED_NON_OWNED_RELATIONS;
    let foreignWritten = 0;
    const accepted: CreateMemoryRelationInput[] = [];
    for (const input of withOwnedSource) {
      if (owned.has(input.target_id)) {
        accepted.push(input);
        continue;
      }
      if (
        existingForeign.has(input.target_id) &&
        allowed.includes(input.relation_type) &&
        foreignWritten < RELATION_CAP_PER_SAVE
      ) {
        foreignWritten += 1;
        accepted.push(input);
      }
    }

    const dropped = inputs.length - accepted.length;
    if (dropped > 0) {
      this.logger.warn(
        `createMany: dropped ${dropped} of ${inputs.length} relation(s) (source not owned, target not owned with a type outside the allowlist, over the non-owned cap, or missing target)`,
      );
    }
    if (accepted.length === 0) {
      return 0;
    }
    const result = await client.memoryRelation.createMany({
      data: accepted,
      skipDuplicates: true,
    });
    return result.count;
  }

  findOutgoing(memoryId: string, options: FindRelationsOptions = {}) {
    return this.prisma.memoryRelation.findMany({
      where: {
        source_id: memoryId,
        ...(options.includeInvalidated ? {} : { invalidated_at: null }),
      },
    });
  }

  findIncoming(memoryId: string, options: FindRelationsOptions = {}) {
    return this.prisma.memoryRelation.findMany({
      where: {
        target_id: memoryId,
        ...(options.includeInvalidated ? {} : { invalidated_at: null }),
      },
    });
  }

  /**
   * BFS over the memory graph, bidirectional (outgoing + incoming).
   * Uses a recursive CTE with a visited[] array to prevent cycles.
   * Authorization is enforced inside the CTE with the shared visibility
   * fragment (ALY-36) on the root and on EVERY hop, so a path through a
   * memory the caller cannot see is never traversed, even when an attacker
   * controls rootId. A visible invalidated root is allowed (D-15). Bounded
   * by `maxDepth` (DTO max 5), the visited[] guard and a final LIMIT (D-26).
   *
   * Archived rule: the root and every hop hide ANOTHER author's
   * archived row (the caller's own archived rows stay), so the walk never
   * passes through an archived teammate row.
   *
   * Returns one row per distinct node with the shallowest depth.
   * Wrap in `withQueryTimeout` at the caller level for a hard ceiling
   * on long-running walks.
   */
  async findGraph(
    rootId: string,
    scope: MemoryVisibilityScope,
    opts: FindGraphOptions,
    tx?: Prisma.TransactionClient,
  ): Promise<FindGraphResult> {
    const {
      relationTypes,
      includeInvalidated = false,
      minStrength = 0,
    } = opts;
    // AC-23 / D-26: the DTO rejects values over the caps; a call from inside
    // the code is clamped here so the recursion and the result stay bounded.
    const maxDepth = clampGraphDepth(opts.maxDepth);
    const limit = clampGraphNodes(opts.limit);

    const typeFilter =
      relationTypes && relationTypes.length > 0
        ? Prisma.sql`AND mr.relation_type = ANY(${relationTypes}::text[])`
        : Prisma.empty;

    const invalidatedRelFilter = includeInvalidated
      ? Prisma.empty
      : Prisma.sql`AND mr.invalidated_at IS NULL`;

    // minStrength applies symmetrically here and in findEdges — if only
    // applied on the CTE, traversal shrinks but the edge set can still
    // surface weaker relations, leaving visually disconnected nodes.
    const strengthFilter = Prisma.sql`AND mr.strength >= ${minStrength}`;

    const client = tx ?? this.prisma;
    const nodes = await client.$queryRaw<GraphNodeRaw[]>(Prisma.sql`
      WITH RECURSIVE graph AS (
        SELECT
          m.id,
          m.title,
          COALESCE(m.tags, ARRAY[]::text[]) as tags,
          m.priority_score,
          m.created_at,
          m.invalidated_at,
          0 as depth,
          ARRAY[m.id]::text[] as visited
        FROM memories m
        WHERE m.id = ${rootId}
          AND ${visible(scope, "m", true)}

        UNION ALL

        SELECT
          neighbor.id,
          neighbor.title,
          COALESCE(neighbor.tags, ARRAY[]::text[]) as tags,
          neighbor.priority_score,
          neighbor.created_at,
          neighbor.invalidated_at,
          g.depth + 1,
          g.visited || neighbor.id
        FROM graph g
        JOIN LATERAL (
          SELECT mr.target_id AS neighbor_id
          FROM memory_relations mr
          WHERE mr.source_id = g.id
            ${invalidatedRelFilter}
            ${typeFilter}
            ${strengthFilter}
            AND NOT (mr.target_id = ANY(g.visited))
          UNION ALL
          SELECT mr.source_id AS neighbor_id
          FROM memory_relations mr
          WHERE mr.target_id = g.id
            ${invalidatedRelFilter}
            ${typeFilter}
            ${strengthFilter}
            AND NOT (mr.source_id = ANY(g.visited))
        ) edges ON true
        JOIN memories neighbor ON neighbor.id = edges.neighbor_id
        WHERE g.depth < ${maxDepth}
          AND ${visible(scope, "neighbor", includeInvalidated)}
      ),
      deduped AS (
        SELECT DISTINCT ON (id)
          id, title, tags, priority_score, created_at, invalidated_at, depth
        FROM graph
        ORDER BY id, depth ASC
      )
      SELECT d.id, d.title, d.tags, d.priority_score, fm.sector AS sector, d.created_at,
        ${reportedInvalidatedAt("fm")} AS invalidated_at, d.depth
      FROM deduped d
      JOIN memories fm ON fm.id = d.id
      ORDER BY d.depth ASC
      LIMIT ${limit}
    `);

    const maxDepthReached = nodes.reduce(
      (acc, n) => Math.max(acc, Number(n.depth)),
      0,
    );
    return { nodes, maxDepthReached };
  }

  /**
   * Fetch edges whose BOTH endpoints are in the given node set. Used
   * after findGraph to return only the edges that fit inside the
   * sub-graph, not every edge touching any of the nodes.
   *
   * The shared visibility fragment is enforced via a JOIN on both
   * endpoints so the method is safe to call with an arbitrary nodeIds
   * list — no implicit trust on upstream authorization. Endpoints may be
   * invalidated (the node set already decided that); they must be visible.
   */
  async findEdges(
    nodeIds: string[],
    scope: MemoryVisibilityScope,
    opts: {
      relationTypes?: string[];
      includeInvalidated?: boolean;
      minStrength?: number;
    } = {},
    tx?: Prisma.TransactionClient,
  ): Promise<GraphEdgeRaw[]> {
    if (nodeIds.length === 0) {
      return [];
    }

    const typeFilter =
      opts.relationTypes && opts.relationTypes.length > 0
        ? Prisma.sql`AND mr.relation_type = ANY(${opts.relationTypes}::text[])`
        : Prisma.empty;

    const invalidatedFilter = opts.includeInvalidated
      ? Prisma.empty
      : Prisma.sql`AND mr.invalidated_at IS NULL`;

    const minStrength = opts.minStrength ?? 0;
    const strengthFilter = Prisma.sql`AND mr.strength >= ${minStrength}`;

    const client = tx ?? this.prisma;
    return client.$queryRaw<GraphEdgeRaw[]>(Prisma.sql`
      SELECT
        mr.id,
        mr.source_id,
        mr.target_id,
        mr.relation_type,
        mr.strength,
        mr.created_by,
        mr.created_at,
        mr.invalidated_at
      FROM memory_relations mr
      JOIN memories src ON src.id = mr.source_id AND ${visible(scope, "src", true)}
      JOIN memories tgt ON tgt.id = mr.target_id AND ${visible(scope, "tgt", true)}
      WHERE mr.source_id = ANY(${nodeIds}::text[])
        AND mr.target_id = ANY(${nodeIds}::text[])
        ${invalidatedFilter}
        ${typeFilter}
        ${strengthFilter}
    `);
  }

  /**
   * All memories visible to the caller — the personal + visible-team
   * union (ALY-24 BR-01) — as lean visualization nodes with a
   * per-node neighbor_count computed in-query (LATERAL, no N+1).
   *
   * The visible team set is bound as a text[] (`team_id = ANY(...)`);
   * an empty set matches no team memory, leaving personal only.
   *
   * neighbor_count applies the same invalidated/minStrength filters as
   * findEdgesInSet and counts only relations whose peer passes the shared
   * visibility fragment (ALY-26 BR-02, ALY-36 AC-05).
   *
   * Archived rule: the node list excludes every archived row; a peer
   * counts unless it is ANOTHER author's archived row (own archived peers
   * still count), the same peer rule as stats and the orphan test.
   * Degree vs displayed edges: they agree for invalidated peers and foreign
   * archived peers. The caller's OWN archived peers still count in the degree
   * and show in graph, relations and neighbours (GET /:id answers 404 for
   * them, accepted), while the full graph drops archived nodes, so a
   * full-graph degree can exceed its displayed edges. It differs from the
   * stats orphan rule only for invalidated peers (stats uses
   * includeInvalidated=true).
   */
  async findScopedNodes(
    opts: FindScopedNodesOptions,
    tx?: Prisma.TransactionClient,
  ): Promise<ScopedNodeRaw[]> {
    const sectorFilter =
      opts.sectors && opts.sectors.length > 0
        ? Prisma.sql`AND m.sector = ANY(${opts.sectors}::text[])`
        : Prisma.empty;

    const scopeFilter = opts.scope
      ? Prisma.sql`AND m.scope = ${opts.scope}`
      : Prisma.empty;

    const invalidatedRelFilter = opts.includeInvalidated
      ? Prisma.empty
      : Prisma.sql`AND mr.invalidated_at IS NULL`;

    const minStrength = opts.minStrength ?? 0;

    const scope: MemoryVisibilityScope = {
      userId: opts.userId,
      tenantId: opts.tenantId,
      teamIds: opts.visibleTeamIds,
    };
    const includeInvalidated = opts.includeInvalidated ?? false;

    const limitClause =
      opts.limit != null ? Prisma.sql`LIMIT ${opts.limit}` : Prisma.empty;

    const client = tx ?? this.prisma;
    return client.$queryRaw<ScopedNodeRaw[]>(Prisma.sql`
      SELECT
        m.id,
        m.title,
        m.sector,
        m.scope,
        m.priority_score,
        m.access_count,
        m.pinned,
        m.created_at,
        nc.neighbor_count
      FROM memories m
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS neighbor_count
        FROM memory_relations mr
        JOIN memories peer
          ON peer.id = CASE WHEN mr.source_id = m.id THEN mr.target_id ELSE mr.source_id END
          AND ${visible(scope, "peer", includeInvalidated)}
        WHERE (mr.source_id = m.id OR mr.target_id = m.id)
          AND mr.strength >= ${minStrength}
          ${invalidatedRelFilter}
      ) nc
      WHERE ${visible(scope, "m", includeInvalidated)}
        AND m.archived_at IS NULL
        ${sectorFilter}
        ${scopeFilter}
      ORDER BY m.priority_score DESC, m.created_at DESC
      ${limitClause}
    `);
  }

  /**
   * Edges whose BOTH endpoints are in the passed node set, with the
   * personal+team union enforced on each endpoint via JOIN — the
   * scoped counterpart of findEdges, safe against arbitrary nodeIds.
   */
  async findEdgesInSet(
    nodeIds: string[],
    opts: FindEdgesInSetOptions,
    tx?: Prisma.TransactionClient,
  ): Promise<ScopedEdgeRaw[]> {
    if (nodeIds.length === 0) {
      return [];
    }

    const invalidatedFilter = opts.includeInvalidated
      ? Prisma.empty
      : Prisma.sql`AND mr.invalidated_at IS NULL`;

    const minStrength = opts.minStrength ?? 0;
    const scope: MemoryVisibilityScope = {
      userId: opts.userId,
      tenantId: opts.tenantId,
      teamIds: opts.visibleTeamIds,
    };
    const includeInvalidated = opts.includeInvalidated ?? false;

    const client = tx ?? this.prisma;
    return client.$queryRaw<ScopedEdgeRaw[]>(Prisma.sql`
      SELECT
        mr.id,
        mr.source_id,
        mr.target_id,
        mr.relation_type,
        mr.strength
      FROM memory_relations mr
      JOIN memories src ON src.id = mr.source_id
        AND ${visible(scope, "src", includeInvalidated)}
      JOIN memories tgt ON tgt.id = mr.target_id
        AND ${visible(scope, "tgt", includeInvalidated)}
      WHERE mr.source_id = ANY(${nodeIds}::text[])
        AND mr.target_id = ANY(${nodeIds}::text[])
        ${invalidatedFilter}
        AND mr.strength >= ${minStrength}
    `);
  }

  /**
   * Single-hop relations for a memory (no recursion). Returns each
   * edge together with the peer it points to, flagged with the
   * direction so the controller can split into outgoing/incoming.
   */
  async findDirectRelations(
    memoryId: string,
    scope: MemoryVisibilityScope,
    opts: FindDirectRelationsOptions = {},
    tx?: Prisma.TransactionClient,
  ): Promise<DirectRelationRaw[]> {
    const direction = opts.direction ?? "both";
    const relTypes = opts.relationTypes ?? [];
    const typeFilter =
      relTypes.length > 0
        ? Prisma.sql`AND mr.relation_type = ANY(${relTypes}::text[])`
        : Prisma.empty;
    const invalidatedFilter = opts.includeInvalidated
      ? Prisma.empty
      : Prisma.sql`AND mr.invalidated_at IS NULL`;
    const minStrength = opts.minStrength ?? 0;
    const strengthFilter = Prisma.sql`AND mr.strength >= ${minStrength}`;
    // The peer must pass the shared fragment; invalidated peers only on
    // opt-in, judged on the D-13 masked expression; foreign archived hidden.
    const peerVisible = visible(scope, "peer", opts.includeInvalidated ?? false);
    const peerInvalidatedAt = reportedInvalidatedAt("peer");

    const queries: Prisma.Sql[] = [];

    if (direction === "outgoing" || direction === "both") {
      queries.push(Prisma.sql`
        SELECT
          mr.id as relation_id,
          mr.relation_type,
          mr.strength,
          mr.invalidated_at as relation_invalidated_at,
          'outgoing'::text as direction,
          peer.id as peer_id,
          peer.title as peer_title,
          ${peerInvalidatedAt} as peer_invalidated_at
        FROM memory_relations mr
        JOIN memories peer ON peer.id = mr.target_id AND ${peerVisible}
        WHERE mr.source_id = ${memoryId}
          ${invalidatedFilter}
          ${typeFilter}
          ${strengthFilter}
      `);
    }

    if (direction === "incoming" || direction === "both") {
      queries.push(Prisma.sql`
        SELECT
          mr.id as relation_id,
          mr.relation_type,
          mr.strength,
          mr.invalidated_at as relation_invalidated_at,
          'incoming'::text as direction,
          peer.id as peer_id,
          peer.title as peer_title,
          ${peerInvalidatedAt} as peer_invalidated_at
        FROM memory_relations mr
        JOIN memories peer ON peer.id = mr.source_id AND ${peerVisible}
        WHERE mr.target_id = ${memoryId}
          ${invalidatedFilter}
          ${typeFilter}
          ${strengthFilter}
      `);
    }

    if (queries.length === 0) {
      return [];
    }

    const combined =
      queries.length === 1
        ? queries[0]
        : Prisma.sql`${queries[0]} UNION ALL ${queries[1]}`;

    const client = tx ?? this.prisma;
    return client.$queryRaw<DirectRelationRaw[]>(combined);
  }

  /**
   * Batch 1-hop lookup for search enrichment. Fetches direct neighbors
   * of N memories in a single query (anti-N+1). Each row carries the
   * `hit_id` it belongs to so the caller can group in memory.
   */
  async findNeighborsForMemories(
    memoryIds: string[],
    scope: MemoryVisibilityScope,
    opts: { includeInvalidated?: boolean } = {},
  ): Promise<BatchNeighborRaw[]> {
    // AC-23: at most MEMORY_HYDRATION_BATCH_MAX hit ids per statement; a
    // longer list is split and the rows joined (never rejected or dropped).
    const rows: BatchNeighborRaw[] = [];
    for (const batch of chunk(memoryIds, MEMORY_HYDRATION_BATCH_MAX)) {
      rows.push(...(await this.findNeighborsBatch(batch, scope, opts)));
    }
    return rows;
  }

  private async findNeighborsBatch(
    memoryIds: string[],
    scope: MemoryVisibilityScope,
    opts: { includeInvalidated?: boolean },
  ): Promise<BatchNeighborRaw[]> {
    // ALY-36.5: the hit side and the peer side both pass the shared
    // fragment (real teams and tenant). Hits may be invalidated rows the
    // caller can already see; peers are invalidated-free unless opted in.
    // Another author's archived peer is hidden here; hydration drops
    // the caller's own archived rows.
    const invalidatedEdgeFilter = opts.includeInvalidated
      ? Prisma.empty
      : Prisma.sql`AND mr.invalidated_at IS NULL`;
    const hitVisible = visible(scope, "hit", true);
    const peerVisible = visible(scope, "peer", opts.includeInvalidated ?? false);

    return this.prisma.$queryRaw<BatchNeighborRaw[]>(Prisma.sql`
      SELECT
        mr.source_id as hit_id,
        mr.id as relation_id,
        mr.relation_type,
        mr.strength,
        'outgoing'::text as direction,
        peer.id as peer_id,
        peer.title as peer_title
      FROM memory_relations mr
      JOIN memories hit ON hit.id = mr.source_id AND ${hitVisible}
      JOIN memories peer ON peer.id = mr.target_id AND ${peerVisible}
      WHERE mr.source_id = ANY(${memoryIds}::text[])
        ${invalidatedEdgeFilter}
      UNION ALL
      SELECT
        mr.target_id as hit_id,
        mr.id as relation_id,
        mr.relation_type,
        mr.strength,
        'incoming'::text as direction,
        peer.id as peer_id,
        peer.title as peer_title
      FROM memory_relations mr
      JOIN memories hit ON hit.id = mr.target_id AND ${hitVisible}
      JOIN memories peer ON peer.id = mr.source_id AND ${peerVisible}
      WHERE mr.target_id = ANY(${memoryIds}::text[])
        ${invalidatedEdgeFilter}
    `);
  }

  /**
   * Wraps a callback in a Prisma transaction that sets a local
   * statement_timeout of 5s so runaway recursive CTEs get killed by
   * Postgres instead of starving the event loop. The callback MUST
   * use the `tx` client passed as argument — SET LOCAL applies only
   * to the transaction's connection, so running queries through
   * `this.prisma` would miss the cap entirely. `findGraph`,
   * `findEdges` and `findDirectRelations` all accept an optional
   * `tx` precisely for this wiring.
   *
   * Timeouts (Prisma P2024 / Postgres 57014) are translated into
   * RequestTimeoutException so the controller can return a proper
   * 408 status.
   */
  async withQueryTimeout<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Constant literal — no injection surface. $executeRaw with a
        // plain tagged template keeps us aligned with the "no Unsafe"
        // principle used elsewhere in this module.
        await tx.$executeRaw`SET LOCAL statement_timeout = '5000ms'`;
        return callback(tx);
      });
    } catch (error) {
      if (isPrismaTimeoutError(error)) {
        throw new RequestTimeoutException("memories.graph_query_timeout");
      }
      throw error;
    }
  }
}

function isPrismaTimeoutError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return error.code === "P2024";
  }
  const err = error as { code?: unknown; message?: unknown } | null;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    code === "P2024" ||
    code === "57014" ||
    message.includes("canceling statement due to statement timeout")
  );
}
