import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Memory, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../database/prisma.service.js";
import {
  buildTagMatchPredicate,
  embeddedTextHash,
  vectorLiteral,
  EMBEDDING_DIMENSIONS,
} from "../../embeddings/infrastructure/embeddings.repository.js";
import { UpdateMemoryDto } from "../dto/create-memory.dto.js";
import {
  MemoryVisibilityScope,
  buildVisibilityFragment,
  requireOrganization,
  NOT_IN_DELETED_TEAM,
  NOT_IN_DELETED_TEAM_SQL,
} from "../domain/memory-access.policy.js";
import {
  ACCESS_FLUSH_LOCK_TIMEOUT_MS,
  LOCK_TIMEOUT_MS,
  MEMORY_HYDRATION_BATCH_MAX,
  chunk,
} from "../domain/limits.js";
import {
  SQL_WHITESPACE_RUN,
  buildMemoryIdentity,
  memoryIdentityLockKey,
  rowMatchesIdentity,
} from "../domain/normalize.js";

/** Who read the memories: the visibility snapshot the access flush restricts by (AC-27). */
export interface AccessReader {
  userId: string;
  tenantId: string | null;
  teamIds: readonly string[];
}

/** Coalesced reads of one memory by one reader. */
export interface AccessBatchEntry {
  id: string;
  count: number;
  lastAccessedAt: Date;
}

export interface AccessBatchResult {
  /** Rows locked and incremented. */
  applied: string[];
  /** Visible rows locked by someone else; skipped, to be carried to the next window. */
  contended: string[];
}

/** Row read under `FOR UPDATE` by updateAggregatedLocked (raw, snake_case). */
export interface LockedMemoryRow {
  id: string;
  title: string | null;
  content: string;
  tags: string[];
  sector: string;
  scope: string;
  created_at: Date;
  updated_at: Date;
}

/** What the pure `compute` callback of updateAggregatedLocked decides. */
export type LockedComputeOutcome =
  | { kind: "write"; content: string; tags: string[] }
  | { kind: "skip"; reason: "contained" | "over_cap" };

export type LockedUpdateResult =
  | {
      kind: "updated";
      row: LockedMemoryRow;
      updated: {
        title: string | null;
        content: string;
        tags: string[];
        updated_at: Date;
        /** true when the vector of `opts.vector` was stored in the same statement as the content. */
        vectorWritten: boolean;
      };
    }
  | { kind: "skipped"; reason: "contained" | "over_cap"; row: LockedMemoryRow }
  /** No lockable row (archived, invalidated, foreign, gone) or the guarded write hit 0 rows. */
  | { kind: "not_found" }
  /** PostgreSQL 55P03: the row lock wait exceeded lock_timeout. */
  | { kind: "lock_timeout" };

/**
 * A vector computed BEFORE the lock (no provider call may run inside it) for
 * the text `embeddedTextHash` identifies. It is stored only if the merged row
 * text hashes to the same value (ALY-36.11, AC-15).
 */
export interface PrecomputedVector {
  embedding: number[];
  model: string;
  /** embeddedTextHash(title, mergedContent) of the embedded text. */
  textHash: string;
  /**
   * v2 vector of the SAME text (ALY-38.9). Written together with v1 only when
   * the hash matches; absent = the v2 columns are NULLed in the same statement.
   */
  v2?: MemoryVectorV2;
}

/** v2 vector + the model label the port returned for it (D-04). */
export interface MemoryVectorV2 {
  embedding: number[];
  model: string;
}

/** v1 vector, its label and the optional v2 pair, as handed to a write. */
export interface MemoryVectorPair {
  embedding: number[];
  model: string;
  v2?: MemoryVectorV2;
}

const V2_NULL_SET = Prisma.sql`embedding_v2 = NULL, embedding_model_v2 = NULL, embedded_at_v2 = NULL`;

export interface LockedUpdateOptions {
  /** Defaults to LOCK_TIMEOUT_MS; s2 passes a smaller value below the save deadline. */
  lockTimeoutMs?: number;
  /**
   * Vector embedded before the lock. When the content computed from the locked
   * row hashes to `textHash` it is written in the same UPDATE; otherwise (a
   * concurrent writer changed the base) the row gets `embedding = NULL`, never
   * a stale vector, and the caller repairs it after the commit.
   */
  vector?: PrecomputedVector;
  /**
   * TEST SEAM ONLY. Awaited inside the transaction after the locked read and
   * before the write, so a real-DB test can force two writers to interleave.
   * Defaults to a no-op; production callers never pass it.
   */
  afterLockedRead?: () => Promise<void>;
}

/** Prisma interactive-transaction headroom on top of the lock wait (ms). */
const LOCKED_TX_HEADROOM_MS = 5000;

/**
 * Every scalar column of `memories` that Prisma's `memory.create` returned
 * (the Unsupported vector / tsvector columns are not part of the Memory type),
 * so a RETURNING row has the same shape as before.
 */
/** Rows the twin probe reads at most; beyond it the probe fails open (duplicate row, never a wrong match). */
const TWIN_PROBE_LIMIT = 200;

const MEMORY_RETURNING = Prisma.sql`id, user_id, title, content, created_at, updated_at, access_count, last_accessed, priority_score, tags, archived_at, embedding_model, embedded_at, invalidated_at, invalidated_by, cluster_id, sector, scope, team_id, tenant_id, pinned`;

/** Timestamp text for a `::timestamp(3)` cast (UTC wall time, like Prisma). */
const utcText = (d: Date): string => d.toISOString();

/** SQLSTATE 55P03 (lock_not_available) as surfaced by Prisma raw queries (P2010 + meta.code). */
export function isLockTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } };
  if (e.meta?.code === "55P03" || e.code === "55P03") return true;
  const text = `${typeof e.message === "string" ? e.message : ""} ${typeof e.meta?.message === "string" ? e.meta.message : ""}`;
  // Fallback while the Prisma P2010 shape is unverified on a real DB: ONLY the
  // exact Postgres text, so statement timeouts, P2028 and deadlocks are never mapped.
  return /canceling statement due to lock timeout/i.test(text);
}

/** Row shape returned by getVisible (raw, snake_case). */
export interface MemoryVisibleRow {
  id: string;
  user_id: string;
  title: string | null;
  content?: string;
  tags: string[];
  priority_score: number;
  sector: string;
  scope: string;
  pinned: boolean;
  team_id: string | null;
  tenant_id: string | null;
  invalidated_at: Date | null;
  access_count: number;
  last_accessed: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Row shape returned by findManyByIdsScoped (raw, snake_case). */
export interface MemoryScopedRow {
  id: string;
  user_id: string;
  title: string | null;
  content?: string;
  tags: string[];
  priority_score: number;
  sector: string;
  scope: string;
  pinned: boolean;
  team_id: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Row shape returned by the raw list path (snake_case). */
export interface MemoryListRow {
  id: string;
  user_id: string;
  title: string | null;
  content?: string;
  tags: string[];
  priority_score: number;
  sector: string;
  scope: string;
  pinned: boolean;
  team_id: string | null;
  access_count: number;
  last_accessed: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Write payload for create(). Placement fields (sector/scope/team_id/
 * tenant_id/pinned) are derived by the service layer — never raw client
 * input. When omitted, the Prisma schema defaults apply so legacy
 * callers keep working (TEMA-2112).
 */
export interface MemoryCreateData {
  title?: string;
  content: string;
  tags?: string[];
  priority_score?: number;
  sector?: string;
  scope?: string;
  team_id?: string | null;
  tenant_id?: string;
  pinned?: boolean;
}

/**
 * Write payload for update(). `pinned` is re-derived by the service when
 * the sector changes; scope/team_id are intentionally NOT updatable here
 * (scope promotion is governed — Phase 4).
 */
export type MemoryUpdateData = UpdateMemoryDto & { pinned?: boolean };

/**
 * Outcome of createUnlessExactDuplicate(). `memory` is the row this save
 * resolves to — the freshly inserted one, or the pre-existing twin when
 * `deduplicated` is true and nothing was written.
 */
export interface GuardedCreateResult {
  memory: Memory;
  deduplicated: boolean;
  /**
   * Only on a dedup: the pre-existing twin has `embedding IS NULL`, so the
   * caller (the twin's author, who just re-sent the same text) can repair it
   * with the guarded vector write (ALY-36.11, AC-16).
   */
  twinEmbeddingMissing?: boolean;
}

export interface GuardedCreateOptions {
  /** ALY-37.7 (AC-14): bounds the total wait for the locks of this save. */
  lockWaitMs?: number;
  /** ALY-342 BR-12: refuses when one more memory does not fit the plan; asked under the plan lock, right before the insert. */
  assertRoom?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** The memory this save replaces. It stays untouched, and the plan is asked, when it is not the saver's own. */
  replace?: {
    targetId: string;
    /** Writes the relation of the new row toward the target, in the same transaction. */
    afterInsert: (tx: Prisma.TransactionClient, memoryId: string, replaced: boolean) => Promise<void>;
  };
}

export interface MemoryListOptions {
  includeContent: boolean;
  limit: number;
  offset: number;
  query?: string;
  tags?: string[];
  /**
   * Case-insensitive any-match tag filter (the search text fallback, AC-25).
   * Default false keeps the exact `&&` / `hasSome` filter of GET /memories.
   */
  tagsIgnoreCase?: boolean;
  /** Sector filter (AC-28). */
  sector?: string;
  /**
   * Any-match sector filter (ALY-126). Forces the raw path; ANDed with `sector`.
   * Values come from the DTO allow-list and are bound, never interpolated.
   */
  sectors?: readonly string[];
  /** Scope filter, narrowed in SQL before the limit (visible-union path). */
  scope?: "personal" | "team";
  priorityGte?: number;
  orphansOnly?: boolean;
  sort?: "updatedAt" | "createdAt" | "priority";
  /** Direction of `sort` (default desc). The id tie-break is always ascending. */
  order?: "asc" | "desc";
  includeRelations?: boolean;
  /**
   * ALY-36 AC-06: own memories plus memories visible through the shared
   * predicate. Default (false/absent) stays owner-only (D-05).
   */
  includeTeam?: boolean;
  /** Organization of the credential: every listed row belongs to it (ALY-331); empty is refused. */
  tenantId: string | null;
  teamIds?: readonly string[];
}

/**
 * Closed map of ORDER BY fragments (ALY-126 BR-02): request values only pick a
 * key, never reach the SQL text. Every ordering ends with `m.id ASC`.
 */
const LIST_ORDER_SQL: Record<
  "updatedAt" | "createdAt" | "priority",
  Record<"asc" | "desc", Prisma.Sql>
> = {
  updatedAt: {
    asc: Prisma.sql`m.updated_at ASC, m.id ASC`,
    desc: Prisma.sql`m.updated_at DESC, m.id ASC`,
  },
  createdAt: {
    asc: Prisma.sql`m.created_at ASC, m.id ASC`,
    desc: Prisma.sql`m.created_at DESC, m.id ASC`,
  },
  priority: {
    asc: Prisma.sql`m.priority_score ASC, m.last_accessed ASC, m.id ASC`,
    desc: Prisma.sql`m.priority_score DESC, m.last_accessed DESC, m.id ASC`,
  },
};

const COUNT_TX_OPTIONS = { timeout: 7000, maxWait: 2000 } as const;

/** Cap of GET /memories/tags (ALY-126 D-09): a constant, never a request parameter. */
export const TAG_NAMES_LIMIT = 100;

export interface PreferenceMemoryRow {
  id: string;
  title: string | null;
  content: string;
  tags: string[];
  created_at: Date;
  updated_at: Date;
}

/**
 * Small, deterministic budget for the preferences briefing (TEMA-2107):
 * this is not semantic search, it's an always-on read of the pinned
 * `preferences` sector, so it needs a hard cap that keeps the payload
 * "a few memories" instead of the whole sector — both an item count and
 * a total-content-char count, whichever is hit first.
 */
export const PREFERENCES_BRIEFING_MAX_ITEMS = 20;
export const PREFERENCES_BRIEFING_MAX_CHARS = 8000;

export interface MemoryStatsRaw {
  total: number;
  active: number;
  archived: number;
  relationsTotal: number;
  orphans: number;
  topConnected: {
    id: string;
    title: string | null;
    relationCount: number;
  } | null;
  /** Only sectors present in the data — canonical zero-fill lives in the service. */
  bySector: Array<{ sector: string; count: number; recentCount: number }>;
  /** Only scopes present in the data — canonical zero-fill lives in the service. */
  byScope: Array<{ scope: string; count: number }>;
}

@Injectable()
export class MemoriesRepository {
  constructor(private readonly prisma: PrismaService) {}

  list(userId: string, options: MemoryListOptions) {
    return this.listByArchiveVisibility(userId, options, false);
  }

  listIncludingArchived(userId: string, options: MemoryListOptions) {
    return this.listByArchiveVisibility(userId, options, true);
  }

  /**
   * Total for the same predicate and filters as list() (limit/offset
   * ignored), so pagination totals cannot drift from the page rows.
   */
  async countList(userId: string, options: MemoryListOptions): Promise<number> {
    // Bounded like getStats: a runaway count must not stall the endpoint.
    // The caller treats a timeout (SQLSTATE 57014) as "no total", not a failure.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5000ms'`;
      const rows = await tx.$queryRaw<Array<{ total: bigint | number }>>(
        Prisma.sql`SELECT COUNT(*) AS total FROM memories m WHERE ${this.rawListWhere(userId, options, false)}`,
      );
      return Number(rows[0]?.total ?? 0);
      // The client timer must outlast the 5 s statement timeout, so Postgres
      // (57014) always fires before Prisma's own P2028.
    }, COUNT_TX_OPTIONS);
  }

  /**
   * Tag names of the caller's visible, active, non-invalidated memories,
   * most frequent first then alphabetical, capped at TAG_NAMES_LIMIT
   * (ALY-126 BR-06). Same visibility predicate as list/stats; bounded by the
   * same 5s statement timeout.
   */
  async listTagNames(
    userId: string,
    visibleTeamIds: readonly string[],
    tenantId: string | null,
  ): Promise<string[]> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5000ms'`;
      const rows = await tx.$queryRaw<Array<{ tag: string }>>(Prisma.sql`
        SELECT t.tag AS tag
        FROM memories m, unnest(m.tags) AS t(tag)
        WHERE ${buildVisibilityFragment(userId, visibleTeamIds, tenantId, "m")}
          AND m.archived_at IS NULL
          AND m.invalidated_at IS NULL
        GROUP BY t.tag
        ORDER BY COUNT(*) DESC, t.tag ASC
        LIMIT ${TAG_NAMES_LIMIT}
      `);
      return rows.map((r) => r.tag);
    }, COUNT_TX_OPTIONS);
  }

  /**
   * Shared WHERE for the raw list path (include_team and orphans). Orphans
   * use the stats definition (AC-31): active and no live relation to a
   * VISIBLE peer, the peer judged by the shared visibility fragment.
   */
  private rawListWhere(
    userId: string,
    options: MemoryListOptions,
    includeArchived: boolean,
  ): Prisma.Sql {
    const teamIds = options.teamIds ?? [];
    const tenantId = requireOrganization(options.tenantId);
    const parts: Prisma.Sql[] = [
      // include_team uses the shared fragment ALONE (AC-04): an author who
      // left the team, or whose team row has a NULL team, loses the row here
      // exactly as in getVisible, search, hydration and stats. Only the
      // default owner-only list keeps `user_id = caller`, in the caller's
      // organization (ALY-331), without the rows of a deleted team (ALY-361).
      options.includeTeam
        ? buildVisibilityFragment(userId, teamIds, tenantId, "m")
        : // AC-28: invalidated rows are never listed.
          Prisma.sql`m.user_id = ${userId} AND m.tenant_id = ${tenantId} AND m.invalidated_at IS NULL AND ${NOT_IN_DELETED_TEAM_SQL}`,
    ];
    if (options.sector) {
      parts.push(Prisma.sql`m.sector = ${options.sector}`);
    }
    if (options.sectors && options.sectors.length > 0) {
      parts.push(Prisma.sql`m.sector = ANY(${[...options.sectors]}::text[])`);
    }
    if (options.scope) {
      parts.push(Prisma.sql`m.scope = ${options.scope}`);
    }
    if (!includeArchived) {
      parts.push(Prisma.sql`m.archived_at IS NULL`);
    }
    if (options.tags && options.tags.length > 0) {
      parts.push(
        options.tagsIgnoreCase
          ? // The same predicate as the search candidate SQL (AC-25).
            buildTagMatchPredicate(options.tags, "m")
          : Prisma.sql`m.tags && ${[...options.tags]}::text[]`,
      );
    }
    if (typeof options.priorityGte === "number") {
      parts.push(Prisma.sql`m.priority_score >= ${options.priorityGte}`);
    }
    const likeQuery = options.query?.trim();
    if (likeQuery) {
      const like = `%${likeQuery.replace(/[\\%_]/g, "\\$&")}%`;
      parts.push(
        Prisma.sql`(m.title ILIKE ${like} OR m.content ILIKE ${like})`,
      );
    }
    if (options.orphansOnly) {
      // Archived-peer rule (ALY-36.5): a peer is visible by the shared
      // fragment AND not another author's archived row (the caller's own
      // archived rows still count). Same rule as stats and the graph, so the
      // three agree and an archived teammate row never leaks as a peer.
      const outgoing = buildVisibilityFragment(userId, teamIds, tenantId, "peer", {
        includeInvalidated: true,
        hideForeignArchived: true,
      });
      const incoming = buildVisibilityFragment(userId, teamIds, tenantId, "peer", {
        includeInvalidated: true,
        hideForeignArchived: true,
      });
      parts.push(
        Prisma.sql`m.invalidated_at IS NULL`,
        Prisma.sql`NOT EXISTS (SELECT 1 FROM memory_relations mr JOIN memories peer ON peer.id = mr.target_id AND ${outgoing} WHERE mr.source_id = m.id AND mr.invalidated_at IS NULL)`,
        Prisma.sql`NOT EXISTS (SELECT 1 FROM memory_relations mr JOIN memories peer ON peer.id = mr.source_id AND ${incoming} WHERE mr.target_id = m.id AND mr.invalidated_at IS NULL)`,
      );
    }
    return Prisma.join(parts, " AND ");
  }

  private listRaw(
    userId: string,
    options: MemoryListOptions,
    includeArchived: boolean,
  ) {
    const content = options.includeContent ? Prisma.sql`, m.content` : Prisma.empty;
    const order = (Object.hasOwn(LIST_ORDER_SQL, options.sort ?? "")
        ? LIST_ORDER_SQL[options.sort as keyof typeof LIST_ORDER_SQL]
        : LIST_ORDER_SQL.priority)[options.order === "asc" ? "asc" : "desc"];
    return this.prisma.$queryRaw<MemoryListRow[]>(Prisma.sql`
      SELECT m.id, m.user_id, m.title${content}, m.tags, m.priority_score,
        m.sector, m.scope, m.pinned, m.team_id, m.access_count,
        m.last_accessed, m.created_at, m.updated_at
      FROM memories m
      WHERE ${this.rawListWhere(userId, options, includeArchived)}
      ORDER BY ${order}
      LIMIT ${options.limit} OFFSET ${options.offset}
    `);
  }

  private listByArchiveVisibility(
    userId: string,
    options: MemoryListOptions,
    includeArchived: boolean,
  ) {
    if (
      options.includeTeam ||
      options.orphansOnly ||
      options.scope ||
      (options.sectors && options.sectors.length > 0)
    ) {
      return this.listRaw(userId, options, includeArchived);
    }
    const select: Prisma.MemorySelect = {
      id: true,
      user_id: true,
      title: true,
      tags: true,
      priority_score: true,
      sector: true,
      scope: true,
      pinned: true,
      team_id: true,
      access_count: true,
      last_accessed: true,
      created_at: true,
      updated_at: true,
    };

    if (options.includeContent) {
      select.content = true;
    }

    const where: Prisma.MemoryWhereInput = {
      user_id: userId,
      tenant_id: requireOrganization(options.tenantId),
      // AC-28: invalidated rows are never listed.
      invalidated_at: null,
      // Under AND: the search text below uses the OR of this level.
      AND: [NOT_IN_DELETED_TEAM],
    };

    if (options.sector) {
      where.sector = options.sector;
    }

    if (!includeArchived) {
      where.archived_at = null;
    }

    if (options.tags && options.tags.length > 0) {
      where.tags = { hasSome: options.tags };
    }

    if (typeof options.priorityGte === "number") {
      where.priority_score = { gte: options.priorityGte };
    }

    if (options.query) {
      const likeQuery = options.query.trim();
      if (likeQuery.length > 0) {
        where.OR = [
          { title: { contains: likeQuery, mode: "insensitive" } },
          { content: { contains: likeQuery, mode: "insensitive" } },
        ];
      }
    }

    const dir = options.order ?? "desc";
    // Every ordering ends with the id tie-break so offset pages are stable.
    const orderBy: Prisma.MemoryOrderByWithRelationInput[] =
      options.sort === "updatedAt"
        ? [{ updated_at: dir }, { id: "asc" }]
        : options.sort === "createdAt"
          ? [{ created_at: dir }, { id: "asc" }]
          : [{ priority_score: dir }, { last_accessed: dir }, { id: "asc" }];

    return this.prisma.memory.findMany({
      where,
      orderBy,
      select,
      take: options.limit,
      skip: options.offset,
    });
  }

  /**
   * Aggregate counters + top-connected pointer powering the Memories
   * dashboard. All queries are scoped to the caller's visibility —
   * the personal + visible-team union (ALY-24 BR-01); one
   * queryRaw computes orphans + topConnected in a single round-trip,
   * two more aggregate the per-sector and per-scope distributions.
   *
   * Wrapped in a 5s statement_timeout to bound dashboard latency for
   * users with large memory graphs — the recursive relation counts
   * scale with active × relations; without the cap a runaway scan
   * can stall the endpoint. Mirrors the pattern used by
   * MemoryRelationsRepository.withQueryTimeout.
   */
  async getStats(
    userId: string,
    visibleTeamIds: readonly string[],
    tenantId: string | null,
  ): Promise<MemoryStatsRaw> {
    // One shared predicate (ALY-36 AC-04). Base sets keep invalidated rows
    // (total/archived always did); `active` and the per-sector/scope
    // aggregates add the archived/invalidated filters explicitly. Peers are
    // "visible" by the same predicate, so edges to peers the caller cannot
    // see never count (AC-05) and the orphan rule equals the list's (AC-31).
    const vis = (
      alias: string,
      includeInvalidated = false,
      hideForeignArchived = false,
    ) =>
      buildVisibilityFragment(userId, visibleTeamIds, tenantId, alias, {
        includeInvalidated,
        hideForeignArchived,
      });
    // Peers and edge endpoints also hide another author's archived row
    // (ALY-36.5); node counts above keep their own archived handling.
    // Stats judges peers with includeInvalidated=true, so the graph degree
    // differs from this orphan rule only for invalidated peers.
    const peer = (alias: string) => vis(alias, true, true);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5000ms'`;

      const [countRows, relationRows, aggregate, sectorRows, scopeRows] =
        await Promise.all([
          tx.$queryRaw<
            Array<{ total: bigint; active: bigint; archived: bigint }>
          >(Prisma.sql`
            SELECT
              -- total/archived never count another author's archived team row
              -- (a count-only oracle); the caller's own archived rows count.
              COUNT(*) FILTER (WHERE m.archived_at IS NULL OR m.user_id = ${userId}) AS total,
              COUNT(*) FILTER (WHERE m.archived_at IS NULL AND m.invalidated_at IS NULL) AS active,
              COUNT(*) FILTER (WHERE m.archived_at IS NOT NULL AND m.user_id = ${userId}) AS archived
            FROM memories m
            WHERE ${vis("m", true)}
          `),
          // An edge counts only when BOTH endpoints are visible.
          tx.$queryRaw<Array<{ relations_total: bigint }>>(Prisma.sql`
            SELECT COUNT(*) AS relations_total
            FROM memory_relations mr
            JOIN memories src ON src.id = mr.source_id AND ${peer("src")}
            JOIN memories tgt ON tgt.id = mr.target_id AND ${peer("tgt")}
            WHERE mr.invalidated_at IS NULL
          `),
          tx.$queryRaw<
            Array<{
              orphans: bigint;
              top_id: string | null;
              top_title: string | null;
              top_count: bigint | null;
            }>
          >(Prisma.sql`
            WITH active_memories AS (
              SELECT m.id, m.title
              FROM memories m
              WHERE ${vis("m")}
                AND m.archived_at IS NULL
            ),
            relation_counts AS (
              -- A relation counts only when its peer is visible too;
              -- scalar subqueries keep every active row, so memories whose
              -- only relations point to hidden peers count 0 (orphans).
              SELECT am.id, am.title, (
                (SELECT COUNT(*) FROM memory_relations mr
                  JOIN memories peer ON peer.id = mr.target_id
                    AND ${peer("peer")}
                  WHERE mr.source_id = am.id AND mr.invalidated_at IS NULL)
                +
                (SELECT COUNT(*) FROM memory_relations mr
                  JOIN memories peer ON peer.id = mr.source_id
                    AND ${peer("peer")}
                  WHERE mr.target_id = am.id AND mr.invalidated_at IS NULL)
              )::int AS relation_count
              FROM active_memories am
            ),
            top AS (
              SELECT id, title, relation_count
              FROM relation_counts
              WHERE relation_count > 0
              ORDER BY relation_count DESC, id ASC
              LIMIT 1
            )
            SELECT
              (SELECT COUNT(*) FROM relation_counts WHERE relation_count = 0) AS orphans,
              (SELECT id FROM top) AS top_id,
              (SELECT title FROM top) AS top_title,
              (SELECT relation_count FROM top) AS top_count
          `),
          tx.$queryRaw<
            Array<{ sector: string; count: bigint; recent_count: bigint }>
          >(Prisma.sql`
            SELECT
              m.sector,
              COUNT(*) AS count,
              COUNT(*) FILTER (
                WHERE m.created_at >= NOW() - INTERVAL '30 days'
              ) AS recent_count
            FROM memories m
            WHERE ${vis("m")}
              AND m.archived_at IS NULL
            GROUP BY m.sector
          `),
          tx.$queryRaw<Array<{ scope: string; count: bigint }>>(Prisma.sql`
            SELECT m.scope, COUNT(*) AS count
            FROM memories m
            WHERE ${vis("m")}
              AND m.archived_at IS NULL
            GROUP BY m.scope
          `),
        ]);

      const counts = countRows[0];
      const total = Number(counts?.total ?? 0);
      const active = Number(counts?.active ?? 0);
      const archived = Number(counts?.archived ?? 0);
      const relationsTotal = Number(relationRows[0]?.relations_total ?? 0);
      const agg = aggregate[0];
      const topConnected =
        agg?.top_id != null && agg.top_count != null
          ? {
              id: agg.top_id,
              title: agg.top_title,
              relationCount: Number(agg.top_count),
            }
          : null;

      return {
        total,
        active,
        archived,
        relationsTotal,
        orphans: Number(agg?.orphans ?? 0),
        topConnected,
        bySector: sectorRows.map((row) => ({
          sector: row.sector,
          count: Number(row.count),
          recentCount: Number(row.recent_count),
        })),
        byScope: scopeRows.map((row) => ({
          scope: row.scope,
          count: Number(row.count),
        })),
      };
    });
  }

  /**
   * Owner-only read (the historical `get`): the row must belong to `userId`,
   * in the organization of the credential (ALY-331) and not in a deleted team (ALY-361).
   * Archived rows are hidden unless `includeArchived`. Mutation paths use this.
   */
  async getOwned(
    userId: string,
    tenantId: string | null,
    id: string,
    opts: { withContent?: boolean; includeArchived?: boolean } = {},
  ) {
    const select = {
      id: true,
      user_id: true,
      title: true,
      ...(opts.withContent ? { content: true } : {}),
      tags: true,
      priority_score: true,
      sector: true,
      scope: true,
      pinned: true,
      team_id: true,
      tenant_id: true,
      invalidated_at: true,
      access_count: true,
      last_accessed: true,
      created_at: true,
      updated_at: true,
    } satisfies Prisma.MemorySelect;

    const where: Prisma.MemoryWhereInput = {
      id,
      user_id: userId,
      tenant_id: requireOrganization(tenantId),
      ...NOT_IN_DELETED_TEAM,
    };
    if (!opts.includeArchived) {
      where.archived_at = null;
    }

    return this.prisma.memory.findFirst({ where, select });
  }

  /**
   * The actor's own active row with whether its vector is missing (ALY-36.11,
   * D-21): lets a retry that ends in a noop repair a row left without a vector.
   * Author-only (`user_id = actor`): a teammate's row yields null.
   */
  async getOwnedEmbeddingState(
    actorUserId: string,
    tenantId: string | null,
    id: string,
  ): Promise<{ title: string | null; content: string; embedding_missing: boolean } | null> {
    const rows = await this.prisma.$queryRaw<
      Array<{ title: string | null; content: string; embedding_missing: boolean }>
    >(Prisma.sql`
      SELECT title, content, (embedding IS NULL) AS embedding_missing
        FROM memories m
       WHERE id = ${id} AND user_id = ${actorUserId} AND tenant_id = ${requireOrganization(tenantId)}
         AND archived_at IS NULL AND invalidated_at IS NULL AND ${NOT_IN_DELETED_TEAM_SQL}
       LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * Visibility-scoped read (ALY-36): own personal OR team-scope in a visible
   * team, through the single shared fragment. Archived rows are hidden.
   */
  async getVisible(
    scope: MemoryVisibilityScope,
    id: string,
    opts: { withContent?: boolean; includeInvalidated?: boolean } = {},
  ): Promise<MemoryVisibleRow | null> {
    const content = opts.withContent ? Prisma.sql`, m.content` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<MemoryVisibleRow[]>(Prisma.sql`
      SELECT m.id, m.user_id, m.title${content}, m.tags, m.priority_score,
        m.sector, m.scope, m.pinned, m.team_id, m.tenant_id, m.invalidated_at,
        m.access_count, m.last_accessed, m.created_at, m.updated_at
      FROM memories m
      WHERE m.id = ${id}
        AND m.archived_at IS NULL
        AND ${buildVisibilityFragment(
          scope.userId,
          scope.teamIds,
          scope.tenantId,
          "m",
          { includeInvalidated: opts.includeInvalidated },
        )}
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  /**
   * Insert guarded against an exact duplicate (TEMA-2138).
   *
   * The smart-save dedup is check-then-insert with a very wide window: the
   * similarity search runs before an embedding call and an LLM conflict
   * resolution, and the new row's embedding is only written *after* the row
   * itself. Two identical saves in flight at the same moment therefore both
   * observe "no duplicate" and both insert.
   *
   * A transaction-scoped advisory lock keyed on the exact-duplicate identity
   * closes that window: the second transaction blocks until the first
   * commits, then finds the twin and writes nothing. The lock is held only
   * across the check and the insert — never across the embedding or LLM
   * calls — so it costs one short transaction per save and only ever
   * contends between byte-identical writes.
   *
   * Scoped to a single owner: two different users writing identical content
   * into the same team still produce two rows, which the conflict resolver
   * handles on the next save. The classified team is not part of the identity
   * (ALY-36.12, AC-17): see buildMemoryIdentity.
   *
   * Under pathological contention the waiter can exceed Prisma's interactive
   * transaction timeout and the save fails loudly. That is the intended
   * trade — a failed save the caller can see beats a silent duplicate.
   *
   * ALY-342: a save that replaces a memory is ONE transaction with it (AC-22), in this order: identity lock, twin check,
   * invalidate the replaced row, plan lock and count, insert, relation. When exactly one row was invalidated the count
   * does not grow, so the plan is not asked (BR-05). Any failure rolls everything back.
   */
  async createUnlessExactDuplicate(
    userId: string,
    data: MemoryCreateData,
    vector?: MemoryVectorPair,
    memberTeamIds: readonly string[] = [],
    opts: GuardedCreateOptions = {},
  ): Promise<GuardedCreateResult> {
    if (
      opts.lockWaitMs !== undefined &&
      (!Number.isInteger(opts.lockWaitMs) || opts.lockWaitMs <= 0)
    ) {
      throw new Error(
        "createUnlessExactDuplicate: lockWaitMs must be a positive integer",
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const tenantId = requireOrganization(data.tenant_id);
      const started = Date.now();
      // One wait budget for every lock of this save: each wait gets what the ones before it left.
      const boundLockWait = async (): Promise<void> => {
        if (opts.lockWaitMs === undefined) return;
        const left = Math.max(1, opts.lockWaitMs - (Date.now() - started));
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${left}ms`}, true)`;
      };

      // ALY-36.12 (AC-17, D-20): ONE identity feeds the lock key AND the twin
      // probe: tenant, user, normalized title, normalized content hash, sorted
      // normalized tags. The LLM-classified team/scope/sector are NOT part of
      // it, so a retry that now classifies elsewhere is the same row, while
      // the same text with different tags is new information.
      const identity = buildMemoryIdentity({
        tenantId,
        userId,
        title: data.title,
        content: data.content,
        tags: data.tags,
      });

      // hashtext() narrows to int4, so distinct keys can collide: a
      // collision only costs extra serialization, never a wrong answer,
      // because the identity match below is what actually decides.
      // ALY-37.7 (AC-14): a save under a deadline bounds the WAIT for this lock
      // (transaction-local lock_timeout, fails loudly with 55P03 like the s1
      // transaction timeout). The twin check itself is never skipped.
      await boundLockWait();
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${memoryIdentityLockKey(identity)}))`;

      // Twin probe, inside the same transaction and AFTER the lock. Postgres
      // cannot recompute the shared JS normalization exactly, so SQL narrows by
      // the cheap columns (tenant, saver, active rows, normalized title via
      // normalize(NFKC) + whitespace collapse; a legacy NULL title counts as "")
      // and rowMatchesIdentity decides content and tags with the same helpers
      // the lock key was built from. The saver's own rows only (user_id =
      // $saver), and only rows the saver can still SEE (shared visibility
      // predicate: personal, or team scope in one of the saver's CURRENT teams
      // with a non-NULL team_id): a row in a team the saver left must not
      // swallow the save. The classified team of THIS save is not a filter.
      // At most TWIN_PROBE_LIMIT rows are read; exceeding it fails open (a
      // duplicate row is created), never a wrong match.
      const candidates = await tx.$queryRaw<
        Array<Memory & { twin_embedding_missing: boolean }>
      >(Prisma.sql`
        SELECT ${MEMORY_RETURNING}, (embedding IS NULL) AS twin_embedding_missing
        FROM memories m
        WHERE ${buildVisibilityFragment(userId, memberTeamIds, identity.tenantId, "m")}
          AND m.user_id = ${identity.userId}
          AND m.archived_at IS NULL
          AND btrim(regexp_replace(normalize(coalesce(m.title, ''), NFKC), ${SQL_WHITESPACE_RUN}, ' ', 'g'), ' ') = ${identity.title}
        ORDER BY m.created_at DESC, m.id
        LIMIT ${TWIN_PROBE_LIMIT}
      `);
      const twinRow = candidates.find((row) => rowMatchesIdentity(row, identity));

      if (twinRow) {
        // AC-16: the twin is the saver's own row. Report a missing vector so
        // the caller can repair it.
        const { twin_embedding_missing, ...twin } = twinRow;
        return {
          memory: twin as Memory,
          deduplicated: true,
          twinEmbeddingMissing: twin_embedding_missing === true,
        };
      }

      const id = randomUUID();
      const { replace } = opts;
      let replaced = false;
      if (replace) {
        await boundLockWait();
        replaced = (await this.invalidate(tx, userId, tenantId, replace.targetId, id)) === 1;
      }
      if (!replaced && opts.assertRoom) {
        await boundLockWait();
        await opts.assertRoom(tx);
      }
      const memory = await this.insertWithVector(tx, userId, tenantId, data, vector, id);
      await replace?.afterInsert(tx, id, replaced);
      return { memory, deduplicated: false };
    });
  }

  /**
   * The raw-SQL INSERT that replaced `memory.create` (ALY-36.11, AC-15): same
   * columns, same values, same defaults, plus the vector in the SAME statement
   * (and so the same transaction). `id` is a v4 uuid from the caller, like
   * Prisma's `@default(uuid())`; created_at / updated_at / last_accessed are
   * one JS instant bound as `timestamp(3)` (the column type), like Prisma's
   * client-side `now()`; tags are bound `text[]`; optional placement columns
   * are omitted when not given so the schema defaults apply. The vector is
   * bound and cast, never inlined.
   */
  private async insertWithVector(
    tx: Prisma.TransactionClient,
    userId: string,
    tenantId: string,
    data: MemoryCreateData,
    vector: MemoryVectorPair | undefined,
    id: string,
  ): Promise<Memory> {
    const now = utcText(new Date());
    const columns: Array<[string, Prisma.Sql]> = [
      ["id", Prisma.sql`${id}`],
      ["user_id", Prisma.sql`${userId}`],
      ["tenant_id", Prisma.sql`${tenantId}`],
      ["title", Prisma.sql`${data.title || ""}`],
      ["content", Prisma.sql`${data.content}`],
      ["tags", Prisma.sql`${data.tags || []}::text[]`],
      ["priority_score", Prisma.sql`${data.priority_score || 0.5}`],
      ["access_count", Prisma.sql`${0}::int`],
      ["last_accessed", Prisma.sql`${now}::timestamp(3)`],
      ["created_at", Prisma.sql`${now}::timestamp(3)`],
      ["updated_at", Prisma.sql`${now}::timestamp(3)`],
    ];
    if (data.sector !== undefined) columns.push(["sector", Prisma.sql`${data.sector}`]);
    if (data.scope !== undefined) columns.push(["scope", Prisma.sql`${data.scope}`]);
    if (data.team_id !== undefined) columns.push(["team_id", Prisma.sql`${data.team_id}`]);
    if (data.pinned !== undefined) columns.push(["pinned", Prisma.sql`${data.pinned}`]);
    if (vector) {
      columns.push(
        ["embedding", Prisma.sql`${vectorLiteral(vector.embedding, EMBEDDING_DIMENSIONS)}::vector`],
        ["embedding_model", Prisma.sql`${vector.model}`],
        ["embedded_at", Prisma.sql`NOW()`],
      );
    }
    // ALY-38.9: the v2 pair rides in the SAME INSERT (literal column names,
    // bound vector and label); absent = the columns are simply not written.
    const v2Names = vector?.v2
      ? Prisma.sql`, embedding_v2, embedding_model_v2, embedded_at_v2`
      : Prisma.empty;
    const v2Values = vector?.v2
      ? Prisma.sql`, ${vectorLiteral(vector.v2.embedding, EMBEDDING_DIMENSIONS)}::vector, ${vector.v2.model}, NOW()`
      : Prisma.empty;
    // Column names are the literals above (never input), so Prisma.raw is safe here.
    const names = Prisma.join(columns.map(([name]) => Prisma.raw(name)), ", ");
    const values = Prisma.join(columns.map(([, value]) => value), ", ");
    const rows = await tx.$queryRaw<Memory[]>(Prisma.sql`
      INSERT INTO memories (${names}${v2Names}) VALUES (${values}${v2Values})
      RETURNING ${MEMORY_RETURNING}
    `);
    return rows[0];
  }

  /**
   * Plain PATCH of fields. The service routes every real text change through
   * updateWithEmbedding; this path still never leaves a v2 vector next to a
   * different text (ALY-38.9, AC-03): when title or content is part of the
   * data, ONE statement writes them and NULLs the v2 columns if the text
   * differs from the row. v1 keeps its pre-existing policy (untouched here).
   */
  async update(actorUserId: string, tenantId: string | null, id: string, data: MemoryUpdateData) {
    const organization = requireOrganization(tenantId);
    if (data.title !== undefined || data.content !== undefined) {
      const sets: Prisma.Sql[] = [];
      const changed: Prisma.Sql[] = [];
      if (data.title !== undefined) {
        sets.push(Prisma.sql`title = ${data.title}`);
        changed.push(Prisma.sql`coalesce(title, '') IS DISTINCT FROM ${data.title}`);
      }
      if (data.content !== undefined) {
        sets.push(Prisma.sql`content = ${data.content}`);
        changed.push(Prisma.sql`content IS DISTINCT FROM ${data.content}`);
      }
      if (data.tags !== undefined) sets.push(Prisma.sql`tags = ${data.tags}::text[]`);
      if (data.priority_score !== undefined) sets.push(Prisma.sql`priority_score = ${data.priority_score}`);
      if (data.sector !== undefined) sets.push(Prisma.sql`sector = ${data.sector}`);
      if (data.pinned !== undefined) sets.push(Prisma.sql`pinned = ${data.pinned}`);
      const textChanged = Prisma.join(changed, " OR ");
      const rows = await this.prisma.$queryRaw<Memory[]>(Prisma.sql`
        UPDATE memories SET ${Prisma.join(sets, ", ")},
          updated_at = ${utcText(new Date())}::timestamp(3),
          embedding_v2 = CASE WHEN ${textChanged} THEN NULL ELSE embedding_v2 END,
          embedding_model_v2 = CASE WHEN ${textChanged} THEN NULL ELSE embedding_model_v2 END,
          embedded_at_v2 = CASE WHEN ${textChanged} THEN NULL ELSE embedded_at_v2 END
        WHERE id = ${id} AND user_id = ${actorUserId} AND tenant_id = ${organization}
        RETURNING ${MEMORY_RETURNING}, embedding_model_v2, embedded_at_v2
      `);
      if (!rows[0]) {
        throw new NotFoundException("memories.not_found");
      }
      return rows[0];
    }
    return this.prisma.memory.update({
      where: { id, user_id: actorUserId, tenant_id: organization },
      data: {
        title: data.title,
        content: data.content,
        tags: data.tags,
        priority_score: data.priority_score,
        sector: data.sector,
        pinned: data.pinned,
        updated_at: new Date(),
      },
    });
  }

  /**
   * PATCH that changes title or content (ALY-36.11, AC-18): ONE statement
   * writes the changed fields AND the new vector, so the row never exists with
   * new text and the old vector. The vector was embedded before the call for
   * `${newTitle ?? observed.title}\n\n${newContent ?? observed.content}`; if the
   * field the patch does NOT set no longer equals what was observed (someone
   * else edited it between the read and this write), the statement stores
   * `embedding = NULL` instead of a vector of the wrong text (D-21: the index
   * route or the next identical save repairs it). The write carries
   * `user_id = actorUserId`.
   *
   * @throws NotFoundException when the actor's row is gone.
   */
  async updateWithEmbedding(
    actorUserId: string,
    tenantId: string | null,
    id: string,
    data: MemoryUpdateData,
    vector: MemoryVectorPair,
    observed: { title: string | null; content: string },
  ): Promise<Memory> {
    const organization = requireOrganization(tenantId);
    const sets: Prisma.Sql[] = [];
    if (data.title !== undefined) sets.push(Prisma.sql`title = ${data.title}`);
    if (data.content !== undefined) sets.push(Prisma.sql`content = ${data.content}`);
    if (data.tags !== undefined) sets.push(Prisma.sql`tags = ${data.tags}::text[]`);
    if (data.priority_score !== undefined) sets.push(Prisma.sql`priority_score = ${data.priority_score}`);
    if (data.sector !== undefined) sets.push(Prisma.sql`sector = ${data.sector}`);
    if (data.pinned !== undefined) sets.push(Prisma.sql`pinned = ${data.pinned}`);

    // The embedded text is only right while the fields the patch leaves alone
    // still hold what was embedded.
    const unchanged: Prisma.Sql[] = [];
    if (data.title === undefined) {
      unchanged.push(Prisma.sql`coalesce(title, '') = ${observed.title ?? ""}`);
    }
    if (data.content === undefined) {
      unchanged.push(Prisma.sql`content = ${observed.content}`);
    }
    const stillValid = unchanged.length > 0 ? Prisma.join(unchanged, " AND ") : Prisma.sql`TRUE`;
    const literal = vectorLiteral(vector.embedding, EMBEDDING_DIMENSIONS);
    // ALY-38.9: v2 follows the SAME stillValid guard as v1; without a v2
    // vector the three v2 columns are NULLed in this statement (the text changed).
    const v2Set = vector.v2
      ? Prisma.sql`embedding_v2 = CASE WHEN ${stillValid} THEN ${vectorLiteral(vector.v2.embedding, EMBEDDING_DIMENSIONS)}::vector ELSE NULL END,
        embedding_model_v2 = CASE WHEN ${stillValid} THEN ${vector.v2.model} ELSE NULL END,
        embedded_at_v2 = CASE WHEN ${stillValid} THEN NOW() ELSE NULL END`
      : V2_NULL_SET;

    const rows = await this.prisma.$queryRaw<Memory[]>(Prisma.sql`
      UPDATE memories SET ${Prisma.join(sets, ", ")},
        updated_at = ${utcText(new Date())}::timestamp(3),
        embedding = CASE WHEN ${stillValid} THEN ${literal}::vector ELSE NULL END,
        embedding_model = CASE WHEN ${stillValid} THEN ${vector.model} ELSE NULL END,
        embedded_at = CASE WHEN ${stillValid} THEN NOW() ELSE NULL END,
        ${v2Set}
      WHERE id = ${id} AND user_id = ${actorUserId} AND tenant_id = ${organization}
      RETURNING ${MEMORY_RETURNING}
    `);
    if (!rows[0]) {
      throw new NotFoundException("memories.not_found");
    }
    return rows[0];
  }

  async delete(actorUserId: string, tenantId: string | null, id: string) {
    return this.prisma.memory.delete({
      where: { id, user_id: actorUserId, tenant_id: requireOrganization(tenantId) },
    });
  }

  /**
   * Fetch a specific set of memories by id, scoped to the owner. Used
   * by the 2-phase retrieval hydration path — after searchMemoriesLight
   * picks the hits we want to show with full content.
   */
  async findManyByIds(
    userId: string,
    tenantId: string | null,
    ids: string[],
    options: { includeContent?: boolean } = {},
  ) {
    if (ids.length === 0) {
      return [];
    }
    return this.prisma.memory.findMany({
      where: {
        id: { in: ids },
        user_id: userId,
        tenant_id: requireOrganization(tenantId),
      },
      select: {
        id: true,
        title: true,
        tags: true,
        priority_score: true,
        sector: true,
        scope: true,
        pinned: true,
        team_id: true,
        created_at: true,
        updated_at: true,
        ...(options.includeContent ? { content: true } : {}),
      },
    });
  }

  /**
   * Fetch a specific set of memories by id, scoped to the same
   * personal+team union used by searchMemoriesLight/searchMemoriesFts
   * — (scope='personal' AND user_id=X) OR (scope='team' AND
   * team_id IN visibleTeamIds) — instead of findManyByIds' bare
   * user_id=userId. Needed wherever the ids being hydrated may belong
   * to a teammate (e.g. TEMA-2097's graph-expansion stream): a bare
   * user_id filter silently drops every team-scoped peer owned by
   * someone else, which is the opposite of a scope leak — it makes
   * graph expansion useless for team collaboration.
   * `includeContent` serves search content hydration (ALY-24 D-02).
   */
  async findManyByIdsScoped(
    ids: string[],
    userId: string,
    visibleTeamIds: readonly string[],
    opts: { includeContent?: boolean; tenantId: string | null },
  ): Promise<MemoryScopedRow[]> {
    if (ids.length === 0) {
      return [];
    }
    // AC-23: at most MEMORY_HYDRATION_BATCH_MAX ids per statement; a longer
    // list is split (never rejected, never truncated) and the rows joined.
    const rows: MemoryScopedRow[] = [];
    for (const batch of chunk(ids, MEMORY_HYDRATION_BATCH_MAX)) {
      rows.push(...(await this.findBatchByIdsScoped(batch, userId, visibleTeamIds, opts)));
    }
    return rows;
  }

  private findBatchByIdsScoped(
    ids: string[],
    userId: string,
    visibleTeamIds: readonly string[],
    opts: { includeContent?: boolean; tenantId: string | null },
  ): Promise<MemoryScopedRow[]> {
    // ALY-36: the one shared predicate (tenant included). `user_id` is
    // selected so callers can derive `owned`; `tenant_id` is not exposed.
    const content = opts.includeContent ? Prisma.sql`, m.content` : Prisma.empty;
    return this.prisma.$queryRaw<MemoryScopedRow[]>(Prisma.sql`
      SELECT m.id, m.user_id, m.title, m.tags, m.priority_score, m.sector,
        m.scope, m.pinned, m.team_id, m.created_at, m.updated_at${content}
      FROM memories m
      WHERE m.id = ANY(${ids}::text[])
        AND m.archived_at IS NULL
        AND ${buildVisibilityFragment(
          userId,
          visibleTeamIds,
          opts.tenantId,
          "m",
        )}
    `);
  }

  async updateAccessCount(actorUserId: string, tenantId: string | null, id: string) {
    return this.prisma.memory.update({
      where: { id, user_id: actorUserId, tenant_id: requireOrganization(tenantId) },
      data: {
        access_count: { increment: 1 },
        last_accessed: new Date(),
      },
    });
  }

  /**
   * Access-count flush (ALY-36.20, AC-27, D-28; replaces the old unordered increment,
   * TEMA-2103). A SYSTEM job that acts on behalf of readers: it is not scoped by
   * `user_id = actor` (exempt in mutation-guards); the READER's visibility
   * fragment restricts it in SQL instead, so a reader can never bump a row they
   * cannot see and a teammate's read of a team memory still counts (D-07).
   *
   * One short transaction, no provider call inside:
   *  1. lock the visible rows `ORDER BY id FOR NO KEY UPDATE SKIP LOCKED` (the lock the
   *     UPDATE needs anyway; unlike FOR UPDATE it does not conflict with the FOR KEY SHARE
   *     that foreign-key inserts take, and it still conflicts with an author's FOR UPDATE). The id order is
   *     a global lock order (two flushers cannot deadlock); SKIP LOCKED means a row
   *     held by someone else (an author's `updateAggregatedLocked`) is never
   *     waited on; it is reported as `contended` so the queue carries it over;
   *  2. `access_count = access_count + n`, `last_accessed = GREATEST(last_accessed, LEAST(t, now()))`
   *     (the app clock is clamped to the DB clock, in UTC because the column is timestamp(3)
   *     without zone, so a skewed instance cannot pin a future last_accessed)
   *     for the locked ids only, from bound arrays (no raw data in the SQL text).
   * Rows not visible to the reader are in neither list (no oracle).
   */
  async applyAccessBatch(
    reader: AccessReader,
    entries: readonly AccessBatchEntry[],
  ): Promise<AccessBatchResult> {
    if (entries.length === 0) {
      return { applied: [], contended: [] };
    }
    const ordered = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const ids = ordered.map((e) => e.id);
    return this.prisma.$transaction(async (tx): Promise<AccessBatchResult> => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${ACCESS_FLUSH_LOCK_TIMEOUT_MS}ms`}, true)`;
      const visible = buildVisibilityFragment(
        reader.userId,
        reader.teamIds,
        reader.tenantId,
        "m",
      );
      const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT m.id
          FROM memories m
         WHERE m.id = ANY(${ids}::text[])
           AND ${visible}
         ORDER BY m.id
           FOR NO KEY UPDATE OF m SKIP LOCKED`);
      const lockedIds = locked.map((r) => r.id);
      const lockedSet = new Set(lockedIds);

      if (lockedIds.length > 0) {
        const mine = ordered.filter((e) => lockedSet.has(e.id));
        await tx.$executeRaw(Prisma.sql`
          UPDATE memories m
             SET access_count = m.access_count + v.n,
                 last_accessed = GREATEST(m.last_accessed, LEAST(v.t, (now() AT TIME ZONE 'UTC')::timestamp(3)))
            FROM unnest(
                   ${mine.map((e) => e.id)}::text[],
                   ${mine.map((e) => e.count)}::int[],
                   ${mine.map((e) => e.lastAccessedAt.toISOString())}::timestamp(3)[]
                 ) AS v(id, n, t)
           WHERE m.id = v.id`);
      }

      // Visible but not locked = held by someone else (carry over). Anything else is
      // invisible or gone: dropped silently, never reported back as a distinction.
      const rest = ids.filter((id) => !lockedSet.has(id));
      let contended: string[] = [];
      if (rest.length > 0) {
        const held = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT m.id
            FROM memories m
           WHERE m.id = ANY(${rest}::text[])
             AND ${visible}
           ORDER BY m.id`);
        contended = held.map((r) => r.id);
      }
      return { applied: lockedIds, contended };
    });
  }

  /**
   * Mark the ACTOR's own memory as superseded by another (newer) memory
   * (ALY-36.9, AC-07/AC-34). The authorship check lives in the SQL write:
   * `user_id = actorUserId`, so a teammate's memory (or one the actor cannot
   * touch) is never modified, whatever the LLM or the caller decided. The
   * record is kept in place; archived and already-invalidated rows match
   * nothing, so the first invalidation wins (immutable-graph semantics).
   *
   * Requires a Prisma transaction client so this runs atomically alongside
   * the insert of the corresponding `supersedes` edge.
   *
   * @returns the affected row count. Callers treat anything other than 1 as
   *   "the target is not the actor's to invalidate": they fall back to ADD
   *   (reason `target_not_owned`) and leave the target untouched.
   */
  async invalidate(
    tx: Prisma.TransactionClient,
    actorUserId: string,
    tenantId: string | null,
    memoryId: string,
    invalidatedBy: string,
  ): Promise<number> {
    if (memoryId === invalidatedBy) {
      throw new BadRequestException("memories.self_supersede");
    }
    const result = await tx.memory.updateMany({
      where: {
        id: memoryId,
        user_id: actorUserId,
        tenant_id: requireOrganization(tenantId),
        invalidated_at: null,
        archived_at: null,
      },
      data: {
        invalidated_at: new Date(),
        invalidated_by: invalidatedBy,
        updated_at: new Date(),
      },
    });
    return result.count;
  }

  /**
   * UPDATE as ONE transaction (ALY-36.8, AC-14/AC-36). Under READ COMMITTED a
   * second writer blocks on `SELECT ... FOR UPDATE` and, once the first
   * commits, re-reads the MERGED row, so `compute` (containment, idempotency,
   * cap) always runs on the freshly locked content. Containment alone is not
   * a lock: without FOR UPDATE two different addenda read the same base and
   * the last write wins.
   *
   * `lock_timeout` is applied with a bound `set_config(..., true)` (the
   * transaction-local equivalent of SET LOCAL, no string built from input). A
   * 55P03 is returned as `{ kind: "lock_timeout" }` and never retried. The
   * guarded write carries `user_id = actorUserId`, `invalidated_at IS NULL`
   * and `archived_at IS NULL`; archived rows are neither locked nor written.
   *
   * `compute` must be pure and synchronous. The lock is never held across an
   * embedding or LLM call: the caller runs every provider call before this.
   */
  async updateAggregatedLocked(
    actorUserId: string,
    tenantId: string | null,
    id: string,
    compute: (row: LockedMemoryRow) => LockedComputeOutcome,
    opts: LockedUpdateOptions = {},
  ): Promise<LockedUpdateResult> {
    const organization = requireOrganization(tenantId);
    const lockTimeoutMs = opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
      throw new Error("updateAggregatedLocked: lockTimeoutMs must be a positive integer");
    }
    try {
      return await this.prisma.$transaction(
        async (tx): Promise<LockedUpdateResult> => {
          await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
          const rows = await tx.$queryRaw<LockedMemoryRow[]>(Prisma.sql`
            SELECT id, title, content, tags, sector, scope, created_at, updated_at
              FROM memories
             WHERE id = ${id}
               AND user_id = ${actorUserId}
               AND tenant_id = ${organization}
               AND archived_at IS NULL
               AND invalidated_at IS NULL
               FOR UPDATE`);
          const row = rows[0];
          if (!row) return { kind: "not_found" };

          const outcome = compute(row);
          if (outcome.kind === "skip") {
            return { kind: "skipped", reason: outcome.reason, row };
          }
          if (opts.afterLockedRead) await opts.afterLockedRead();

          // ALY-36.11: content + vector in ONE statement. The vector (embedded
          // before the lock) is stored only if it was computed for exactly this
          // text; otherwise the old vector is cleared, never kept (D-21).
          const updatedAt = new Date();
          const vectorWritten =
            opts.vector !== undefined &&
            opts.vector.textHash === embeddedTextHash(row.title, outcome.content);
          // ALY-38.9: v2 is written with v1 only for the exact merged text hash;
          // in every other case (both branches) the v2 columns are NULLed in
          // this same statement, never kept next to the new text.
          const v2Set =
            vectorWritten && opts.vector!.v2
              ? Prisma.sql`embedding_v2 = ${vectorLiteral(opts.vector!.v2.embedding, EMBEDDING_DIMENSIONS)}::vector, embedding_model_v2 = ${opts.vector!.v2.model}, embedded_at_v2 = NOW()`
              : V2_NULL_SET;
          const vectorSet = vectorWritten
            ? Prisma.sql`embedding = ${vectorLiteral(opts.vector!.embedding, EMBEDDING_DIMENSIONS)}::vector, embedding_model = ${opts.vector!.model}, embedded_at = NOW(), ${v2Set}`
            : Prisma.sql`embedding = NULL, embedding_model = NULL, embedded_at = NULL, ${v2Set}`;
          const written = await tx.$executeRaw(Prisma.sql`
            UPDATE memories SET content = ${outcome.content}, tags = ${outcome.tags}::text[], updated_at = ${utcText(updatedAt)}::timestamp(3), ${vectorSet}
             WHERE id = ${id} AND user_id = ${actorUserId} AND tenant_id = ${organization} AND invalidated_at IS NULL AND archived_at IS NULL`);
          if (written !== 1) return { kind: "not_found" };
          return {
            kind: "updated",
            row,
            updated: {
              title: row.title,
              content: outcome.content,
              tags: outcome.tags,
              updated_at: updatedAt,
              vectorWritten,
            },
          };
        },
        // Prisma aborts an interactive transaction after `timeout` (default
        // 5 s, maxWait 2 s). It must outlive the lock wait, otherwise Prisma
        // cancels first and the 55P03 mapping never fires.
        { timeout: lockTimeoutMs + LOCKED_TX_HEADROOM_MS, maxWait: LOCKED_TX_HEADROOM_MS },
      );
    } catch (err) {
      if (isLockTimeoutError(err)) return { kind: "lock_timeout" };
      throw err;
    }
  }

  /**
   * Relocation candidates (TEMA-2071): personal/knowledge is exactly the
   * shape the F1 backfill left every pre-existing memory in, so this is
   * the "hasn't been through the opt-in relocation flow yet" set.
   */
  async listRelocationCandidates(
    userId: string,
    tenantId: string | null,
    options: { limit: number; offset: number },
  ) {
    const where: Prisma.MemoryWhereInput = {
      user_id: userId,
      tenant_id: requireOrganization(tenantId),
      scope: "personal",
      sector: "knowledge",
      archived_at: null,
      invalidated_at: null,
    };

    const [candidates, total] = await this.prisma.$transaction([
      this.prisma.memory.findMany({
        where,
        orderBy: { created_at: "asc" },
        select: {
          id: true,
          title: true,
          content: true,
          tags: true,
          created_at: true,
          updated_at: true,
        },
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.memory.count({ where }),
    ]);

    return { candidates, total };
  }

  /**
   * Pinned preferences briefing (TEMA-2107): sector='preferences' implies
   * pinned=true by construction (resolveMemoryPlacement) and is always
   * scope='personal' (PERSONAL_SECTORS in sector-heuristics.ts) — so a
   * plain user_id filter is sufficient, no personal+team visibility union
   * needed here. `pinned: true` is kept anyway as a defensive, explicit
   * filter even though it's implied by sector.
   * A row of a deleted team is left out for the same reason.
   *
   * Not the 2-phase light/hydrate pattern used by search() — preferences
   * are meant to be read in full, so `content` is selected directly.
   *
   * Ordered by `priority_score` desc (then `updated_at` desc as a
   * deterministic tiebreaker) so the most important preferences survive
   * the budget cut first.
   *
   * Budget: capped by `maxItems` (Prisma `take`) AND by cumulative
   * `content` length (`maxChars`) — whichever limit is hit first wins.
   * The first item is always kept even if it alone exceeds the char
   * budget, so a single long preference never degrades the briefing to
   * empty.
   */
  async findPinnedPreferences(
    userId: string,
    tenantId: string,
    options: { maxItems?: number; maxChars?: number } = {},
  ): Promise<PreferenceMemoryRow[]> {
    const maxItems = options.maxItems ?? PREFERENCES_BRIEFING_MAX_ITEMS;
    const maxChars = options.maxChars ?? PREFERENCES_BRIEFING_MAX_CHARS;

    const rows = await this.prisma.memory.findMany({
      where: {
        user_id: userId,
        tenant_id: tenantId,
        sector: "preferences",
        pinned: true,
        archived_at: null,
        invalidated_at: null,
        ...NOT_IN_DELETED_TEAM,
      },
      orderBy: [{ priority_score: "desc" }, { updated_at: "desc" }],
      select: {
        id: true,
        title: true,
        content: true,
        tags: true,
        created_at: true,
        updated_at: true,
      },
      take: maxItems,
    });

    const capped: PreferenceMemoryRow[] = [];
    let charsUsed = 0;
    for (const row of rows) {
      const contentLength = row.content?.length ?? 0;
      if (capped.length > 0 && charsUsed + contentLength > maxChars) {
        break;
      }
      capped.push(row);
      charsUsed += contentLength;
    }
    return capped;
  }

  /**
   * Governed personal->team promotion (TEMA-2073/Phase 4 — see the note on
   * MemoryUpdateData above, this is that promotion path). Guarded to only
   * relocate memories still in `scope=personal` owned by the caller and
   * not invalidated; a second call against an already-relocated id is a
   * safe no-op (count 0), so the caller can detect and skip it.
   */
  async relocateToTeam(
    actorUserId: string,
    tenantId: string | null,
    id: string,
    data: { sector: string; teamId: string; pinned: boolean },
  ) {
    const organization = requireOrganization(tenantId);
    const result = await this.prisma.memory.updateMany({
      where: {
        id,
        user_id: actorUserId,
        tenant_id: organization,
        scope: "personal",
        invalidated_at: null,
      },
      data: {
        scope: "team",
        team_id: data.teamId,
        sector: data.sector,
        pinned: data.pinned,
        updated_at: new Date(),
      },
    });
    if (result.count === 0) {
      return null;
    }
    return this.prisma.memory.findFirst({
      where: { id, user_id: actorUserId, tenant_id: organization },
    });
  }
}
