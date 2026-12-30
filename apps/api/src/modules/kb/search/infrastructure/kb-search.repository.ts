import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../../database/prisma.service.js";
import type { KbSpaceKind } from "../../kb.contract.js";
import type { KbPrincipal } from "../../policy/kb-policy.types.js";
import { readableSpacesWhere } from "../../policy/readable-space-ids.js";
import { RRF_LEG_LIMIT_SQL, RRF_ORDER_BY, rrfCtes } from "../rrf.sql.js";
import { PGVECTOR_VERSION_PROBE, cosineDistance, vectorScanSettings } from "../vector-search.js";
import type { KbQueryVector } from "../vector-search.js";

/** Levels of the `under_page` walk: the same bound as the database cycle trigger (ALY-42 BR-06). */
const SUBTREE_MAX_DEPTH = 64;
/** The statement runs under this `statement_timeout` (transaction local); the database cancels a runaway search. */
const SEARCH_STATEMENT_TIMEOUT = "3000ms";
const SEARCH_TX_TIMEOUT_MS = 8_000;

/** Nodes of the compiled tsquery above which a query is refused: bounds the real cost, not the token count. */
const MAX_TSQUERY_NODES = 128;

/** A search the caller is entitled to: every ACL input is required, there is no way to omit one. */
export interface KbSearchParams {
  tenantId: string;
  /** Raw user text: ONE bound parameter of `websearch_to_tsquery('simple', ...)`, never part of the SQL text. */
  text: string;
  limit: number;
  /** Spaces the search may touch, already authorized by the service (the policy is re-applied in the statement). */
  spaceIds: string[];
  principal: KbPrincipal;
  spaceKind: KbSpaceKind | null;
  /** `false` leaves every personal-space chunk out (BR-01, D-07). */
  includePersonal: boolean;
  /** `under_page`: the page and its live descendants (inside `spaceIds`). */
  subtreeRootId: string | null;
  /**
   * The checked query vector (ALY-48 AC-06): present = hybrid statement (full-text and vector legs
   * fused with RRF); absent or null = the full-text statement of ALY-43.
   */
  vector?: KbQueryVector | null;
}

/** TEST ONLY input of `searchUnscopedForTest`: every live page of the tenant, no ACL. */
export interface KbUnscopedTestSearchParams {
  tenantId: string;
  text: string;
  limit: number;
}

/** The query compiles to more tsquery nodes than `MAX_TSQUERY_NODES` (the service answers a specific 422). */
export class KbSearchQueryTooComplexError extends Error {
  constructor() {
    super("search query too complex");
    this.name = "KbSearchQueryTooComplexError";
  }
}

export interface StatementInput {
  tenantId: string;
  text: string;
  limit: number;
  acl: Omit<KbSearchParams, "tenantId" | "text" | "limit" | "vector"> | null;
  vector: KbQueryVector | null;
}

export interface KbSearchRow {
  chunkId: string;
  pageId: string;
  shortId: string;
  title: string;
  spaceKind: KbSpaceKind;
  projectKey: string | null;
  stale: boolean;
  breadcrumb: string;
  headingPath: string[];
  /** Stored outline index of the chunk's heading path (ALY-54 D-04); null until the backfill re-indexes the page. */
  headingIndex: number | null;
  snippet: string;
  rank: number;
}

interface HitDbRow {
  chunk_id: string;
  page_id: string;
  short_id: string;
  title: string;
  space_kind: KbSpaceKind;
  project_key: string | null;
  stale: boolean;
  breadcrumb: string;
  heading_path: string[];
  heading_index: number | null;
  snippet: string;
  rank: number;
}

/** Characters of the matching chunk returned as the snippet (contract: at most 300). */
const SNIPPET_CHARS = 300;

/**
 * Chunk full-text search (ALY-43 D-30, D-33). Raw SQL only (`tsv` is an `Unsupported` column). The ACL is
 * INSIDE the statement: tenant, the readable space ids, the live page and the live space are WHERE
 * conditions, never a filter over the returned rows. No business rule lives here.
 */
@Injectable()
export class KbSearchRepository {
  /** Cached pgvector version probe (D-111). */
  private extversion: Promise<string | null> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ids of the spaces the caller can read that a search with this kind, personal and team rule can
   * touch (the 500 cap counts exactly these). One set-based, tenant scoped query, never cached. With
   * `projectTeamIds` (ALY-155 BR-01, BR-02, D-04) one predicate keeps only the project spaces of those
   * teams on top of the unchanged read ACL; company and personal spaces are untouched and `[]` drops
   * every project space. Without it the statement is the same text and values as before the filter.
   */
  async readableSpaceIds(
    principal: KbPrincipal,
    options: { spaceKind: KbSpaceKind | null; includePersonal: boolean; projectTeamIds?: readonly string[] },
  ): Promise<string[]> {
    if (!principal.active) return [];
    const kindFilter = options.spaceKind === null ? Prisma.empty : Prisma.sql`AND s.kind::text = ${options.spaceKind}`;
    const personalFilter = options.includePersonal ? Prisma.empty : Prisma.sql`AND s.kind <> 'personal'`;
    const teamFilter =
      options.projectTeamIds === undefined
        ? Prisma.empty
        : Prisma.sql` AND (s.kind <> 'project' OR p.team_id = ANY(${[...options.projectTeamIds]}::text[]))`;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT s.id
        FROM kb_spaces s
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
       WHERE ${readableSpacesWhere(principal)}
         ${kindFilter}
         ${personalFilter}${teamFilter}`);
    return rows.map((row) => row.id);
  }

  /** Space of a project by project key or project id, inside the tenant; the oldest row wins. */
  async findProjectSpaceId(tenantId: string, projectRef: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT s.id
        FROM kb_spaces s
        JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
       WHERE s.tenant_id = ${tenantId} AND s.kind = 'project' AND (p.key = ${projectRef} OR p.id = ${projectRef})
       ORDER BY s.created_at, s.id
       LIMIT 1`);
    return rows[0]?.id ?? null;
  }

  /** The search of a caller: the ACL inputs are required by the type. */
  search(params: KbSearchParams): Promise<KbSearchRow[]> {
    const { tenantId, text, limit, vector, ...acl } = params;
    return this.run({ tenantId, text, limit, acl, vector: vector ?? null });
  }

  /**
   * TEST ONLY: the same statement and guard without the ACL (ALY-43.10 differential). Its only caller
   * is the test seam of `KbSearchService`; a structural spec pins that.
   */
  searchUnscopedForTest(params: KbUnscopedTestSearchParams): Promise<KbSearchRow[]> {
    return this.run({ tenantId: params.tenantId, text: params.text, limit: params.limit, acl: null, vector: null });
  }

  /**
   * Installed pgvector version, probed once per instance (one per process under Nest); a failed probe
   * is not cached and this request uses the bounded fallback (vector-search.ts, D-111).
   */
  private async pgvectorVersion(): Promise<string | null> {
    if (this.extversion === null) {
      this.extversion = this.prisma
        .$queryRaw<Array<{ extversion: string }>>(PGVECTOR_VERSION_PROBE)
        .then((rows) => rows[0]?.extversion ?? null);
      this.extversion.catch(() => (this.extversion = null));
    }
    try {
      return await this.extversion;
    } catch {
      return null;
    }
  }

  private async run(params: StatementInput): Promise<KbSearchRow[]> {
    const { acl, vector } = params;
    const hybrid = vector !== null;
    const subtreeRootId = acl?.subtreeRootId ?? null;
    const subtreeCte =
      subtreeRootId === null
        ? Prisma.empty
        : Prisma.sql`, subtree(id, depth) AS (
        SELECT r.id, 1
          FROM kb_pages r
         WHERE r.tenant_id = ${params.tenantId} AND r.id = ${subtreeRootId} AND r.deleted_at IS NULL
        UNION ALL
        SELECT k.id, st.depth + 1
          FROM kb_pages k
          JOIN subtree st ON k.parent_id = st.id
         WHERE k.tenant_id = ${params.tenantId} AND k.deleted_at IS NULL AND st.depth < ${SUBTREE_MAX_DEPTH}::int
      )`;
    const where = aclWhere(params.tenantId, acl);
    const statement = hybrid
      ? hybridStatement(params, vector, subtreeCte, where)
      : Prisma.sql`
      ${qCte(params.text)}${subtreeCte}
      SELECT ${hitColumns(Prisma.sql`ts_rank_cd(c.tsv, q.query)::float8`)}
        FROM kb_chunks c
        CROSS JOIN q
        ${CHUNK_JOINS}
       ${where(FTS_MATCH)}
       ORDER BY rank DESC, c.page_id ASC, c.ordinal ASC
       LIMIT ${params.limit}::int`;
    const scanSettings = hybrid ? vectorScanSettings(await this.pgvectorVersion()) : [];

    const rows = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${SEARCH_STATEMENT_TIMEOUT}, true)`);
        // Pre-flight on the q row, before any chunk is touched: a too complex query is a 422, not an empty 200.
        const shape = await tx.$queryRaw<Array<{ nodes: number }>>(
          Prisma.sql`SELECT numnode(websearch_to_tsquery('simple', ${params.text}))::int AS nodes`,
        );
        const nodes = Number(shape[0]?.nodes ?? 0);
        if (nodes > MAX_TSQUERY_NODES) throw new KbSearchQueryTooComplexError();
        if (nodes === 0) return [];
        // SET LOCAL: transaction scoped, so the HNSW settings never leak to another request (D-111).
        for (const set of scanSettings) await tx.$executeRaw(set);
        return tx.$queryRaw<HitDbRow[]>(statement);
      },
      { timeout: SEARCH_TX_TIMEOUT_MS },
    );
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      pageId: r.page_id,
      shortId: r.short_id,
      title: r.title,
      spaceKind: r.space_kind,
      projectKey: r.project_key,
      stale: r.stale,
      breadcrumb: r.breadcrumb,
      headingPath: r.heading_path,
      headingIndex: r.heading_index,
      snippet: r.snippet,
      rank: Number(r.rank),
    }));
  }
}

/** Joins every leg and the hit select use: the live page row and its space, the project and team the policy reads. */
const CHUNK_JOINS = Prisma.sql`JOIN kb_pages pg ON pg.id = c.page_id AND pg.tenant_id = c.tenant_id AND pg.space_id = c.space_id
        JOIN kb_spaces s ON s.id = pg.space_id AND s.tenant_id = pg.tenant_id
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id`;

const FTS_MATCH = Prisma.sql`AND c.tsv @@ q.query`;

/** The one-row `q` relation every statement starts with (the tsquery, from ONE bound text parameter). */
function qCte(text: string): Prisma.Sql {
  return Prisma.sql`WITH RECURSIVE q AS (
        SELECT websearch_to_tsquery('simple', ${text}) AS query
      )`;
}

/**
 * Hit columns of ALY-43 (plus the chunk id and, ALY-54 D-04, the stored heading index) over `c`, `pg`, `s`,
 * `p`; `rank` is the statement's own score. Shared by the full-text and the hybrid statements.
 */
function hitColumns(rank: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`c.id AS chunk_id, c.page_id, pg.short_id, pg.title, s.kind::text AS space_kind, p.key AS project_key,
             (pg.revision <> c.page_revision) AS stale,
             c.breadcrumb, COALESCE(c.heading_path, ARRAY[]::text[]) AS heading_path, c.heading_index AS heading_index,
             left(c.text, ${SNIPPET_CHARS}::int) AS snippet,
             ${rank} AS rank`;
}

/**
 * THE one ACL WHERE of the search (ALY-43 D-30, ALY-48 BR-04): tenant, the tsquery guard, readable
 * space ids, live page, live space, the kind and personal rules, the subtree, then the read policy
 * again. Both legs of the hybrid statement and the full-text statement are built from it, with only
 * their own match condition in the slot, so they cannot drift. `acl === null` is the TEST ONLY
 * unscoped form (tenant, guard and live filters only).
 */
export function aclWhere(tenantId: string, acl: StatementInput["acl"]): (match: Prisma.Sql) => Prisma.Sql {
  // Same condition as the subtree CTE in `run` (non-null root id), never truthiness.
  const subtreeFilter = acl !== null && acl.subtreeRootId !== null ? Prisma.sql`AND c.page_id IN (SELECT id FROM subtree)` : Prisma.empty;
  const spaceFilter = acl === null ? Prisma.empty : Prisma.sql`AND c.space_id = ANY(${acl.spaceIds}::text[])`;
  const kindFilter = acl?.spaceKind ? Prisma.sql`AND s.kind::text = ${acl.spaceKind}` : Prisma.empty;
  const personalFilter = acl !== null && !acl.includePersonal ? Prisma.sql`AND s.kind <> 'personal'` : Prisma.empty;
  // Last on purpose: the policy fragment holds its own ORs; every condition before it is a plain AND.
  const policyFilter = acl === null ? Prisma.empty : Prisma.sql`AND ${readableSpacesWhere(acl.principal)}`;
  // The guard reads the one-row `q` relation: a constant-false InitPlan makes the chunk scan a
  // one-time-filter Result. It refuses the tsquery classes that match everything (`!a`, `!a | b`,
  // `a | !b`: they match the empty tsvector), an empty one, and one over MAX_TSQUERY_NODES.
  const queryGuard = Prisma.sql`AND (SELECT numnode(g.query) > 0 AND numnode(g.query) <= ${MAX_TSQUERY_NODES}::int AND NOT (g.query @@ ''::tsvector) FROM q g)`;
  return (match) => Prisma.sql`WHERE c.tenant_id = ${tenantId}
         ${queryGuard}
         ${spaceFilter}
         AND pg.deleted_at IS NULL
         AND s.deleted_at IS NULL
         ${kindFilter}
         ${personalFilter}
         ${subtreeFilter}
         ${match}
         ${policyFilter}`;
}

/**
 * Hybrid statement (ALY-48 AC-06, AC-07, D-111): the full-text leg (ALY-43 order) and the vector leg
 * (cosine distance, only chunks embedded with the persisted current model and dimensions), each its
 * own top 50 under the same ACL WHERE, fused with RRF (rrf.sql.ts), then the hit columns of the fused
 * chunks, limited to the request limit. One hit per chunk, as in the full-text search.
 * Exported (with `aclWhere`) only so the real-database suite can EXPLAIN the exact statement (ALY-48.4).
 */
export function hybridStatement(
  params: StatementInput,
  vector: KbQueryVector,
  subtreeCte: Prisma.Sql,
  where: (match: Prisma.Sql) => Prisma.Sql,
): Prisma.Sql {
  const vectorMatch = Prisma.sql`AND c.embedding IS NOT NULL AND c.embedding_model = ${vector.model}::text AND c.embedding_dim = ${vector.dimensions}::int`;
  const ftsLeg = Prisma.sql`
        SELECT x.chunk_id, row_number() OVER (ORDER BY x.rank DESC, x.page_id ASC, x.ordinal ASC) AS rnk
          FROM (
            SELECT c.id AS chunk_id, c.page_id, c.ordinal, ts_rank_cd(c.tsv, q.query)::float8 AS rank
              FROM kb_chunks c
              CROSS JOIN q
              ${CHUNK_JOINS}
             ${where(FTS_MATCH)}
             ORDER BY rank DESC, c.page_id ASC, c.ordinal ASC
             ${RRF_LEG_LIMIT_SQL}
          ) x`;
  // Ties at the LIMIT 50 boundary are by design: a secondary sort key would defeat the HNSW index scan.
  const vecLeg = Prisma.sql`
        SELECT y.chunk_id, row_number() OVER (ORDER BY y.distance ASC, y.chunk_id COLLATE "C" ASC) AS rnk
          FROM (
            SELECT c.id AS chunk_id, (${cosineDistance(vector.literal)})::float8 AS distance
              FROM kb_chunks c
              ${CHUNK_JOINS}
             ${where(vectorMatch)}
             ORDER BY ${cosineDistance(vector.literal)}
             ${RRF_LEG_LIMIT_SQL}
          ) y`;
  return Prisma.sql`
      ${qCte(params.text)}${subtreeCte},
      ${rrfCtes(ftsLeg, vecLeg)}
      SELECT ${hitColumns(Prisma.sql`fu.score`)}
        FROM fused fu
        JOIN kb_chunks c ON c.id = fu.chunk_id AND c.tenant_id = ${params.tenantId}
        ${CHUNK_JOINS}
       ${RRF_ORDER_BY}
       LIMIT ${params.limit}::int`;
}
