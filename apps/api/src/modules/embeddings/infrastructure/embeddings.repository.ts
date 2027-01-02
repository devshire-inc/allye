import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { PrismaService } from "../../../database/prisma.service.js";
import { SearchableTable } from "../dto/search-similar.dto.js";
import { buildVisibilityFragment, NOT_IN_DELETED_TEAM_SQL } from "../../memories/domain/memory-access.policy.js";
import { LLM_CONFIG, type LlmConfig } from "../../llm/llm.config.js";
import type { EmbeddingVersion } from "../../llm/ports/embedding.port.js";
import {
  assertEmbeddingVersion,
  resolveEmbeddingVersion,
  thresholdsFor,
} from "../embedding-thresholds.js";

/**
 * Vector column per embedding version (AC-10, D-04). A literal allowlist: the
 * column is NEVER built from input. Unknown versions resolve to v1.
 */
const VECTOR_COLUMN = { v1: "embedding", v2: "embedding_v2" } as const;

/**
 * `<alias.>embedding` or `<alias.>embedding_v2` as raw SQL. Both the alias and
 * the column come from literals (alias is validated like buildTagMatchPredicate).
 */
export function vectorColumnSql(version: EmbeddingVersion, alias?: string): Prisma.Sql {
  if (alias !== undefined && !/^[a-z_][a-z0-9_]*$/.test(alias)) {
    throw new Error("invalid sql alias");
  }
  const col = VECTOR_COLUMN[assertEmbeddingVersion(version)];
  return Prisma.raw(alias ? `${alias}.${col}` : col);
}

/** At most one NULL-v2 count per table per this window, per process. */
export const V2_NULL_ROWS_LOG_INTERVAL_MS = 10 * 60 * 1000;

/** Interactive-transaction timeout: above the 5 s SET LOCAL statement_timeout (Prisma's default is 5 s). */
export const V2_NULL_ROWS_TX_TIMEOUT_MS = 15_000;

export type V2NullRowsTable = "memories" | "api_endpoint_embeddings";

/**
 * AC-13: a v2 search silently omits embeddable rows whose embedding_v2 is NULL
 * (not yet backfilled / failed v2 write). This logs, throttled and OFF the
 * response path, how many such rows a table has:
 * `embedding.v2.null_rows_excluded table=<t> count=<n>` (counts only). It never
 * throws, is never awaited by a search and is only called for v2 searches.
 */
export class V2NullRowsMonitor {
  private readonly lastAt = new Map<string, number>();
  /** One count at a time per process: never a pile-up on a slow table. */
  private inFlight = false;

  constructor(
    private readonly prisma: {
      $transaction: <T>(fn: (tx: any) => Promise<T>, options?: { timeout?: number }) => Promise<T>; // eslint-disable-line @typescript-eslint/no-explicit-any
    },
    private readonly logger: Logger,
  ) {}

  note(table: V2NullRowsTable): void {
    try {
      if (this.inFlight) return;
      const now = Date.now();
      const last = this.lastAt.get(table);
      if (last !== undefined && now - last < V2_NULL_ROWS_LOG_INTERVAL_MS) return;
      this.lastAt.set(table, now);
      this.inFlight = true;
      void this.count(table)
        .catch(() => undefined)
        .finally(() => {
          this.inFlight = false;
        });
    } catch {
      this.inFlight = false;
      /* never affects the search */
    }
  }

  private async count(table: V2NullRowsTable): Promise<void> {
    // Lazy: backfill.service imports this file (value import), so a static
    // import here would be circular.
    const { buildCountSql } = await import("../backfill.service.js");
    // Literals only (table from the allowlist, predicates are constants, no
    // parameters), so the raw fragment carries no input. A short transaction
    // with a LOCAL (transaction-scoped) 5 s statement timeout bounds the scan.
    const rows = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = 5000`);
      return tx.$queryRaw(Prisma.sql`${Prisma.raw(buildCountSql(table))}`) as Promise<Array<{ n?: unknown }>>;
    }, { timeout: V2_NULL_ROWS_TX_TIMEOUT_MS });
    const n = Number(rows?.[0]?.n);
    if (Number.isInteger(n) && n > 0) {
      this.logger.warn(`embedding.v2.null_rows_excluded table=${table} count=${n}`);
    }
  }
}

/**
 * Tag filter of the search candidate SQL (ALY-36 AC-25): the row matches when
 * ANY of its tags equals ANY requested tag, ignoring case. Both sides are
 * lower-cased by Postgres itself (`lower()` on the row tag and on the bound
 * array), so there is no JS/DB case-folding mismatch. The array is one bound
 * parameter: a tag with quotes or SQL is a plain value. This is deliberately
 * NOT `m.tags && $1`: that operator is exact (case-sensitive) and AC-25 asks
 * for case-insensitive; the identity of a memory (normalizeTags) stays
 * case-sensitive and is untouched. A GIN index on tags cannot serve lower(),
 * but the candidate query is ordered by vector distance / ts_rank, which no
 * tag index could serve either; the filter is evaluated per scanned row,
 * before the LIMIT, in the same statement as the ranking.
 */
export function buildTagMatchPredicate(
  tags: readonly string[],
  alias: string = "m",
): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) {
    throw new Error("invalid sql alias");
  }
  return Prisma.sql`EXISTS (SELECT 1 FROM unnest(${Prisma.raw(alias)}.tags) AS t(tag) WHERE lower(t.tag) IN (SELECT lower(w) FROM unnest(${[...tags]}::text[]) AS w))`;
}

/** `AND <tag predicate>` for a WHERE; empty when no tags are requested. */
export function buildTagFilterFragment(
  tags: readonly string[],
  alias: string = "m",
): Prisma.Sql {
  return tags.length === 0
    ? Prisma.empty
    : Prisma.sql`AND ${buildTagMatchPredicate(tags, alias)}`;
}

export interface SimilarityResult {
  id: string;
  table: string;
  title: string;
  content: string;
  similarity: number;
  sector?: string;
  scope?: string;
  /** Real char_length(content) of memory candidates; `content` is only the 500-char snippet. */
  content_length?: number;
}

export interface MemorySimilarityResult {
  id: string;
  title: string;
  content: string;
  tags: string[];
  similarity: number;
  created_at: Date;
  updated_at: Date;
}

/**
 * Lightweight search result — same shape as MemorySimilarityResult minus
 * the (TOAST-heavy) content column. Used by the MemPalace-style
 * 2-phase retrieval: phase 1 triage on metadata, phase 2 hydrates only
 * the rows the caller actually wants.
 */
export interface MemoryLightResult {
  id: string;
  title: string;
  tags: string[];
  priority_score: number;
  similarity: number;
  sector: string;
  scope: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * Same shape as MemoryLightResult so callers can treat vector and FTS
 * streams uniformly (e.g. RRF fusion). `similarity` here carries the
 * ts_rank_cd score, not a cosine similarity.
 */
export interface MemoryFtsResult {
  id: string;
  title: string;
  tags: string[];
  priority_score: number;
  similarity: number;
  sector: string;
  scope: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * Text that is embedded for a memory (title may be null). The SQL staleness
 * guard (embeddedTextHashMatches) recomputes exactly this text in Postgres, so
 * the ALY-38.4 backfill must build the text with this function.
 */
export function buildMemoryEmbeddingText(title: string | null | undefined, content: string): string {
  return `${title ?? ""}\n\n${content}`;
}

/** The only embedding model the memory writers use (kept in the row for audit). */
// Same value as MODEL in llm/infrastructure/gemini-embedding.adapter.ts; a unit
// test (adapter-contract.spec) fails if the two drift.
export const EMBEDDING_MODEL = "gemini-embedding-001";

/** Max rows one POST /embeddings/index/memories call embeds (ALY-36.11, AC-34). */
export const INDEX_MEMORIES_LIMIT = 100;

/**
 * sha256 (hex) of the exact text that is embedded for a memory:
 * `${title}\n\n${content}`, UTF-8. It is the staleness guard of the vector
 * write: Postgres computes the same digest over the stored row
 * (`sha256(convert_to(coalesce(title,'') || chr(10) || chr(10) || content,'UTF8'))`),
 * so a vector is only stored when the row still has the text that was embedded.
 * It is deliberately NOT the NFKC-normalized hash of domain/normalize.ts: that
 * normalization cannot be reproduced in SQL, and for a vector the exact text
 * is the stricter (and the correct) identity.
 */
export function embeddedTextHash(title: string | null | undefined, content: string): string {
  return createHash("sha256")
    .update(buildMemoryEmbeddingText(title, content), "utf8")
    .digest("hex");
}

/** Dimension of every stored embedding (`vector(768)` columns; the embeddings service truncates to it). */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * `[a,b,c]` text of a vector, to be BOUND as a parameter and cast with ::vector.
 * Rejects an empty or non-finite vector; with `expectedDimensions` it also
 * rejects a wrong-length vector before it can reach SQL (ALY-36 AC-30; the
 * database would reject the length later, with a worse error). Every
 * embeddings-repository path passes EMBEDDING_DIMENSIONS.
 */
export function vectorLiteral(embedding: number[], expectedDimensions?: number): string {
  if (embedding.length === 0 || !embedding.every((v) => typeof v === "number" && Number.isFinite(v))) {
    throw new Error("embedding must be a non-empty array of finite numbers");
  }
  if (embedding.some((v) => Math.abs(v) > FLOAT4_MAX)) {
    throw new Error("embedding values must be within float4 range");
  }
  if (expectedDimensions !== undefined && embedding.length !== expectedDimensions) {
    throw new Error(`embedding must have ${expectedDimensions} dimensions, got ${embedding.length}`);
  }
  return `[${embedding.join(",")}]`;
}

/** Largest finite float4: pgvector stores single precision. */
const FLOAT4_MAX = 3.4028235e38;

/** 768 floats are a few tens of KB at most; longer text is rejected before it is parsed. */
export const MAX_VECTOR_TEXT_LENGTH = 100_000;

// Unambiguous alternatives (no overlapping quantifiers), so a long digit run cannot backtrack.
const NUMERIC_TOKEN = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i;

/**
 * The public search methods receive the query vector as `[a,b,c]` text (the
 * service formats it). This turns that text into ONE bound parameter with a
 * ::vector cast, after parsing it back to numbers: anything that is not a
 * list of finite numbers of the configured dimension throws here, so text
 * can never reach the statement unvalidated. Never interpolated with Prisma.raw.
 */
export function boundVector(text: string): Prisma.Sql {
  if (typeof text !== "string") {
    throw new Error("embedding vector must be a string like [0.1,0.2,...]");
  }
  if (text.length > MAX_VECTOR_TEXT_LENGTH) {
    throw new Error("embedding vector text is too long");
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error("embedding vector must be a string like [0.1,0.2,...]");
  }
  const tokens = trimmed.slice(1, -1).split(",").map((t) => t.trim());
  if (!tokens.every((t) => NUMERIC_TOKEN.test(t))) {
    throw new Error("embedding vector must contain only finite numbers");
  }
  return Prisma.sql`${vectorLiteral(tokens.map(Number), EMBEDDING_DIMENSIONS)}::vector`;
}

/** SQL boolean: the stored text of the row `memories` still equals the embedded text with this hash. */
export function embeddedTextHashMatches(hash: string): Prisma.Sql {
  return Prisma.sql`encode(sha256(convert_to(coalesce(title, '') || chr(10) || chr(10) || content, 'UTF8')), 'hex') = ${hash}`;
}

export interface UpdateMemoryEmbeddingArgs {
  embedding: number[];
  model: string;
  /** embeddedTextHash(title, content) of the text that was embedded. */
  expectedContentHash?: string;
  /** Alternative guard: the row's updated_at as read. At least one guard is required. */
  expectedUpdatedAt?: Date;
  /** Repair form: write only while the row still has no vector (`embedding IS NULL`). */
  onlyIfMissing?: boolean;
}

/** A vector search must always be tenant-scoped: an empty id would match nothing useful or, worse, be skipped upstream. */
function assertTenantId(tenantId: string): void {
  if (typeof tenantId !== "string" || tenantId.length === 0) {
    throw new Error("tenantId is required for a memory query");
  }
}

@Injectable()
export class EmbeddingsRepository {
  private readonly logger = new Logger(EmbeddingsRepository.name);
  private readonly nullRows: V2NullRowsMonitor;

  constructor(
    private readonly prisma: PrismaService,
    // Absent in specs that build the repository directly: v1 applies.
    @Optional() @Inject(LLM_CONFIG) private readonly llmConfig?: LlmConfig,
  ) {
    this.nullRows = new V2NullRowsMonitor(
      this.prisma as unknown as ConstructorParameters<typeof V2NullRowsMonitor>[0],
      this.logger,
    );
  }

  /** Version whose column every search reads unless the call names one (AC-10). */
  get activeVersion(): EmbeddingVersion {
    return resolveEmbeddingVersion(this.llmConfig?.embeddingActiveVersion);
  }

  /**
   * EMBEDDABLE_ROWS excludes invalidated memories, so a v2 search can never
   * return them. Opting in on v2 would silently omit rows: fail loudly instead.
   */
  private assertNoInvalidatedOnV2(version: EmbeddingVersion, includeInvalidated: boolean): void {
    if (version === "v2" && includeInvalidated) {
      throw new Error("v2 search does not support includeInvalidated: invalidated memories have no v2 vector");
    }
  }

  private noteIfV2(version: EmbeddingVersion, table: V2NullRowsTable): void {
    if (version === "v2") this.nullRows.note(table);
  }

  /**
   * Personal + active-team vector search (ALY-223.2, BR-02, D-02). The tenant
   * and the team set are enforced here, in SQL, through the shared visibility
   * predicate: a caller passing a team it is not authorized for gets no team
   * rows, whatever the upstream resolved. `authorizedTeamIds` is the caller's
   * own membership list (req.user.teamIds); `activeTeamId` only narrows it.
   */
  async searchSimilarMemories(
    userId: string,
    tenantId: string,
    authorizedTeamIds: readonly string[],
    embeddingVector: string,
    limit: number = 10,
    threshold?: number,
    includeInvalidated: boolean = false,
    activeTeamId: string | null = null,
    sector: string | null = null,
    version: EmbeddingVersion = this.activeVersion,
  ): Promise<SimilarityResult[]> {
    assertTenantId(tenantId);
    const vectorParam = boundVector(embeddingVector);
    const v = assertEmbeddingVersion(version);
    this.assertNoInvalidatedOnV2(v, includeInvalidated);
    const col = vectorColumnSql(v);
    const min = threshold ?? thresholdsFor(v).memorySimilar;
    const teamIds =
      activeTeamId !== null && authorizedTeamIds.includes(activeTeamId)
        ? [activeTeamId]
        : [];
    const results = await this.prisma.$queryRaw<SimilarityResult[]>(
      Prisma.sql`
      SELECT
        id,
        'memories' as table,
        COALESCE(title, 'Untitled') as title,
        LEFT(content, 500) as content,
        char_length(content) as content_length,
        sector,
        scope,
        1 - (${col} <=> ${vectorParam}) as similarity
      FROM memories m
      WHERE ${buildVisibilityFragment(userId, teamIds, tenantId, "m", { includeInvalidated })}
        AND (${sector}::text IS NULL OR sector = ${sector})
        AND archived_at IS NULL
        AND ${col} IS NOT NULL
        AND 1 - (${col} <=> ${vectorParam}) >= ${min}
      ORDER BY ${col} <=> ${vectorParam}
      LIMIT ${limit}
    `
    );

    this.noteIfV2(v, "memories");
    return results;
  }

  /**
   * Search for conflict candidates already living in a target team scope
   * (TEMA-2073 relocation apply). Unlike searchSimilarMemories, this never
   * matches the caller's own personal memories — only other `scope=team`
   * rows already parked under `teamId` — and excludes the memory being
   * relocated so it never conflicts with itself. Tenant and team are enforced
   * here (ALY-223.2): a `teamId` outside `authorizedTeamIds` returns nothing.
   */
  async searchSimilarInTeam(
    tenantId: string,
    authorizedTeamIds: readonly string[],
    teamId: string,
    embeddingVector: string,
    excludeMemoryId: string,
    limit: number = 10,
    threshold?: number,
    version: EmbeddingVersion = this.activeVersion,
  ): Promise<SimilarityResult[]> {
    assertTenantId(tenantId);
    const vectorParam = boundVector(embeddingVector);
    const v = assertEmbeddingVersion(version);
    const col = vectorColumnSql(v);
    const min = threshold ?? thresholdsFor(v).teamSimilar;
    if (!authorizedTeamIds.includes(teamId)) return [];
    const results = await this.prisma.$queryRaw<SimilarityResult[]>(
      Prisma.sql`
      SELECT
        id,
        'memories' as table,
        COALESCE(title, 'Untitled') as title,
        LEFT(content, 500) as content,
        char_length(content) as content_length,
        sector,
        scope,
        1 - (${col} <=> ${vectorParam}) as similarity
      FROM memories
      WHERE scope = 'team'
        AND tenant_id = ${tenantId}
        AND team_id = ${teamId}
        AND team_id = ANY(${[...authorizedTeamIds]}::text[])
        AND id != ${excludeMemoryId}
        AND archived_at IS NULL
        AND invalidated_at IS NULL
        AND ${col} IS NOT NULL
        AND 1 - (${col} <=> ${vectorParam}) >= ${min}
      ORDER BY ${col} <=> ${vectorParam}
      LIMIT ${limit}
    `,
    );
    this.noteIfV2(v, "memories");
    return results;
  }

  /**
   * Search memories with full content and metadata for the MCP search endpoint.
   */
  /**
   * 2-phase retrieval, phase 1: vector search that returns metadata
   * only. Skips the `content` column entirely so Postgres doesn't have
   * to detoast it — in practice ~10x smaller payloads on memories
   * with long markdown content.
   */
  async searchMemoriesLight(
    userId: string,
    embeddingVector: string,
    limit: number = 10,
    threshold: number | undefined,
    includeInvalidated: boolean = false,
    visibleTeamIds: readonly string[] = [],
    sector: string | null = null,
    tenantId: string,
    tags: readonly string[] = [],
    version: EmbeddingVersion = this.activeVersion,
  ): Promise<MemoryLightResult[]> {
    const vectorParam = boundVector(embeddingVector);
    const v = assertEmbeddingVersion(version);
    this.assertNoInvalidatedOnV2(v, includeInvalidated);
    const col = vectorColumnSql(v, "m");
    const min = threshold ?? thresholdsFor(v).memoriesLight;
    // ONE visibility rule (ALY-36 AC-04): own personal OR a team the caller
    // is in, tenant included, invalidated hidden unless opted in. The tag
    // filter sits in the same WHERE, so it runs before the LIMIT (AC-25).
    const results = await this.prisma.$queryRaw<MemoryLightResult[]>(
      Prisma.sql`
      SELECT
        m.id,
        COALESCE(m.title, 'Untitled') as title,
        COALESCE(m.tags, ARRAY[]::text[]) as tags,
        m.priority_score,
        m.sector,
        m.scope,
        1 - (${col} <=> ${vectorParam}) as similarity,
        m.created_at,
        m.updated_at
      FROM memories m
      WHERE ${buildVisibilityFragment(userId, visibleTeamIds, tenantId, "m", { includeInvalidated })}
        AND (${sector}::text IS NULL OR m.sector = ${sector})
        AND m.archived_at IS NULL
        ${buildTagFilterFragment(tags)}
        AND ${col} IS NOT NULL
        AND 1 - (${col} <=> ${vectorParam}) >= ${min}
      ORDER BY ${col} <=> ${vectorParam}
      LIMIT ${limit}
    `,
    );
    this.noteIfV2(v, "memories");
    return results;
  }

  /**
   * FTS keyword search stream (TEMA-2095, part of TEMA-2024 hybrid RRF
   * search). Mirrors searchMemoriesLight's scope/sector/invalidated
   * filters, ranking by ts_rank_cd against the generated search_vector
   * column instead of vector distance. No threshold param: the
   * `search_vector @@ plainto_tsquery(...)` match is itself the
   * relevance gate.
   */
  async searchMemoriesFts(
    userId: string,
    query: string,
    limit: number = 10,
    includeInvalidated: boolean = false,
    visibleTeamIds: readonly string[] = [],
    sector: string | null = null,
    tenantId: string,
    tags: readonly string[] = [],
  ): Promise<MemoryFtsResult[]> {
    if (!query || !query.trim()) {
      return [];
    }

    return this.prisma.$queryRaw<MemoryFtsResult[]>(
      Prisma.sql`
      SELECT
        m.id,
        COALESCE(m.title, 'Untitled') as title,
        COALESCE(m.tags, ARRAY[]::text[]) as tags,
        m.priority_score,
        m.sector,
        m.scope,
        ts_rank_cd(m.search_vector, plainto_tsquery('simple', ${query})) as similarity,
        m.created_at,
        m.updated_at
      FROM memories m
      WHERE ${buildVisibilityFragment(userId, visibleTeamIds, tenantId, "m", { includeInvalidated })}
        AND (${sector}::text IS NULL OR m.sector = ${sector})
        AND m.archived_at IS NULL
        ${buildTagFilterFragment(tags)}
        AND m.search_vector @@ plainto_tsquery('simple', ${query})
      ORDER BY ts_rank_cd(m.search_vector, plainto_tsquery('simple', ${query})) DESC
      LIMIT ${limit}
    `,
    );
  }

  // searchMemoriesWithFullContent was removed in F3: the service now
  // does 2-phase retrieval (searchMemoriesLight + findManyByIds).
  // MemorySimilarityResult is kept because it was re-exported; if a
  // future caller needs the same shape, prefer searchMemoriesLight +
  // MemoriesRepository.findManyByIds over adding a new combined
  // method.

  async searchSimilar(
    userId: string,
    tenantId: string,
    embeddingVector: string,
    tables: SearchableTable[],
    limit: number = 10,
    threshold?: number,
    version: EmbeddingVersion = this.activeVersion,
    authorizedTeamIds: readonly string[] = [],
  ): Promise<SimilarityResult[]> {
    const results: SimilarityResult[] = [];

    if (tables.includes(SearchableTable.MEMORIES)) {
      const memories = await this.searchSimilarMemories(
        userId,
        tenantId,
        authorizedTeamIds,
        embeddingVector,
        limit,
        threshold,
        false,
        null,
        null,
        version,
      );
      results.push(...memories);
    }

    // Sort by similarity and take top N
    return results.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
  }

  /**
   * `searchSimilar` without a query vector (ALY-377 AC-10): the query text in
   * the title or the content, as the memory list matches it, under the same
   * visibility. Nothing was compared, so `similarity` is 0.
   */
  async searchSimilarByText(
    userId: string,
    tenantId: string,
    query: string,
    tables: SearchableTable[],
    limit: number = 10,
  ): Promise<SimilarityResult[]> {
    assertTenantId(tenantId);
    const text = query.trim();
    if (!text || !tables.includes(SearchableTable.MEMORIES)) return [];
    const like = `%${text.replace(/[\\%_]/g, "\\$&")}%`;
    return this.prisma.$queryRaw<SimilarityResult[]>(
      Prisma.sql`
      SELECT
        m.id,
        'memories' as table,
        COALESCE(m.title, 'Untitled') as title,
        LEFT(m.content, 500) as content,
        char_length(m.content) as content_length,
        m.sector,
        m.scope,
        0::float8 as similarity
      FROM memories m
      WHERE ${buildVisibilityFragment(userId, [], tenantId, "m", { includeInvalidated: false })}
        AND m.archived_at IS NULL
        AND (m.title ILIKE ${like} OR m.content ILIKE ${like})
      ORDER BY m.priority_score DESC, m.last_accessed DESC, m.id ASC
      LIMIT ${limit}
    `,
    );
  }

  /**
   * Vector write of a memory (ALY-36.11, AC-15/16/34). The ACTOR comes first
   * and is part of the WHERE (`user_id = actor`): nobody can write the vector
   * of a row they did not author, whatever id they hold. A staleness guard is
   * mandatory (content hash and/or updated_at), so a vector computed for old
   * text never lands on a row that changed meanwhile. `onlyIfMissing` makes it
   * the conditional repair of a row whose embedding is NULL.
   *
   * The vector is a bound parameter cast with ::vector (no inlined literal).
   * Pass `tx` to run in the caller's transaction.
   *
   * @returns the affected row count (0 = guard did not match, nothing changed).
   */
  async updateMemoryEmbedding(
    actorUserId: string,
    tenantId: string,
    memoryId: string,
    args: UpdateMemoryEmbeddingArgs,
    tx?: Pick<Prisma.TransactionClient, "$executeRaw">,
  ): Promise<number> {
    assertTenantId(tenantId);
    if (args.expectedContentHash === undefined && args.expectedUpdatedAt === undefined) {
      throw new Error("updateMemoryEmbedding requires a staleness guard (expectedContentHash or expectedUpdatedAt)");
    }
    const vector = vectorLiteral(args.embedding, EMBEDDING_DIMENSIONS);
    const guards: Prisma.Sql[] = [];
    if (args.onlyIfMissing) guards.push(Prisma.sql`AND embedding IS NULL`);
    if (args.expectedContentHash !== undefined) {
      guards.push(Prisma.sql`AND ${embeddedTextHashMatches(args.expectedContentHash)}`);
    }
    if (args.expectedUpdatedAt !== undefined) {
      guards.push(Prisma.sql`AND updated_at = ${args.expectedUpdatedAt.toISOString()}::timestamp(3)`);
    }
    const client = tx ?? this.prisma;
    return client.$executeRaw(Prisma.sql`
      UPDATE memories
      SET
        embedding = ${vector}::vector,
        embedding_model = ${args.model},
        embedded_at = NOW()
      WHERE id = ${memoryId}
        AND user_id = ${actorUserId}
        AND tenant_id = ${tenantId}
        ${Prisma.join(guards, " ")}
    `);
  }

  /**
   * Memory v2 vector write (ALY-38.3). Same guards as updateMemoryEmbedding
   * (actor first, mandatory staleness guard, onlyIfMissing on embedding_v2).
   * Column names are literals; vector, model and ids are bound (BR-07).
   */
  async updateMemoryEmbeddingV2(
    actorUserId: string,
    tenantId: string,
    memoryId: string,
    args: UpdateMemoryEmbeddingArgs,
    tx?: Pick<Prisma.TransactionClient, "$executeRaw">,
  ): Promise<number> {
    assertTenantId(tenantId);
    if (args.expectedContentHash === undefined && args.expectedUpdatedAt === undefined) {
      throw new Error("updateMemoryEmbeddingV2 requires a staleness guard (expectedContentHash or expectedUpdatedAt)");
    }
    const vector = vectorLiteral(args.embedding, EMBEDDING_DIMENSIONS);
    const guards: Prisma.Sql[] = [];
    if (args.onlyIfMissing) guards.push(Prisma.sql`AND embedding_v2 IS NULL`);
    if (args.expectedContentHash !== undefined) {
      guards.push(Prisma.sql`AND ${embeddedTextHashMatches(args.expectedContentHash)}`);
    }
    if (args.expectedUpdatedAt !== undefined) {
      guards.push(Prisma.sql`AND updated_at = ${args.expectedUpdatedAt.toISOString()}::timestamp(3)`);
    }
    const client = tx ?? this.prisma;
    return client.$executeRaw(Prisma.sql`
      UPDATE memories
      SET
        embedding_v2 = ${vector}::vector,
        embedding_model_v2 = ${args.model},
        embedded_at_v2 = NOW()
      WHERE id = ${memoryId}
        AND user_id = ${actorUserId}
        AND tenant_id = ${tenantId}
        ${Prisma.join(guards, " ")}
    `);
  }

  /**
   * The caller's own rows of the credential's organization that have no vector (`embedding IS NULL`, the real
   * condition: embedded_at can disagree), oldest first with an id tiebreak so
   * repeated bounded calls make progress deterministically. Never a row of a deleted team: this text goes to
   * the embedding provider (ALY-361 AC-08).
   */
  async getMemoriesWithoutEmbedding(userId: string, tenantId: string, limit: number = 100) {
    assertTenantId(tenantId);
    return this.prisma.$queryRaw<
      Array<{ id: string; title: string | null; content: string }>
    >(Prisma.sql`
      SELECT id, title, content
        FROM memories m
       WHERE user_id = ${userId} AND tenant_id = ${tenantId} AND embedding IS NULL AND ${NOT_IN_DELETED_TEAM_SQL}
       ORDER BY updated_at ASC, id ASC
       LIMIT ${limit}
    `);
  }
}
