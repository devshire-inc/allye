import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { KbPagesDb } from "../../pages/kb-pages.repository.js";
import { KB_SUBTREE_MAX_DEPTH } from "../../pages/save-hooks.js";
import { pageLockKey } from "../../trash/kb-trash.repository.js";
import { NOW_UTC } from "../../versions/kb-time.js";
import type { ChunkDraft } from "../chunker.js";

export interface IndexCandidate {
  tenantId: string;
  pageId: string;
}

export interface CandidateOptions {
  perTenant: number;
  perTick: number;
  maxAttempts: number;
  /** Backoff after the n-th failed attempt: `min(baseSeconds * 2^(n-1), capSeconds)`. */
  backoffBaseSeconds: number;
  backoffCapSeconds: number;
}

/** A page with what the breadcrumb needs. `indexDirtyAt` is the database text of the column (TZ immune). */
export interface IndexPage {
  id: string;
  tenantId: string;
  spaceId: string;
  title: string;
  contentMd: string;
  revision: number;
  deletedAt: Date | null;
  indexDirtyAt: string | null;
  spaceKind: "company" | "project" | "personal";
  projectName: string | null;
}

export interface ExistingChunk {
  id: string;
  ordinal: number;
  contentHash: string;
  pageRevision: number;
  headingPath: string[];
  /** NULL for a row written before ALY-54.16 (D-04): the next re-index of its page writes it. */
  headingIndex: number | null;
}

/** Final values of a kept row (its content hash, text, breadcrumb and embedding never change). */
export interface ChunkRowUpdate {
  id: string;
  ordinal: number;
  pageRevision: number;
  headingPath: string[];
  headingIndex: number;
}

export interface DirtyStats {
  /** Seconds since the oldest dirty page that can still be retried and is not held, `null` when there is none. */
  oldestAgeSeconds: number | null;
  dirtyPages: number;
  /** Dirty pages at the attempts cap: never selected again until the core marks them again. */
  exhaustedPages: number;
  /** Dirty pages held by the tenant's daily embedding budget (ALY-48 AC-03); 0 when embeddings are off. */
  heldPages: number;
  /**
   * Chunks of enabled tenants not embedded at the persisted model (re-embed backlog, ALY-48 D-114);
   * absent/null when embeddings are off or the bounded count did not finish.
   */
  reembedBacklog?: number | null;
}

/** The persisted current embedding of kb: a chunk embedded with anything else needs embedding (BR-01). */
export interface EmbeddingTarget {
  model: string;
  dimensions: number;
}

/** What makes a dirty page "held" (ALY-48 AC-03, C5): the target and the per-tenant daily budget. */
export interface HeldSpec extends EmbeddingTarget {
  budget: number;
  /** Tenants whose embedding calls are refused for longer than a tick (ALY-377 AC-11). */
  pausedTenants?: readonly string[];
}

export interface ChunkToEmbed {
  id: string;
  contentHash: string;
  breadcrumb: string;
  text: string;
}

/** Pages per marking batch: each batch is its own short transaction under the sweeper lock. */
export const KB_MARK_BATCH_PAGES = 500;
/** A marking batch waits at most this long for a page row (the page lock bound of the chunk writer). */
const MARK_LOCK_TIMEOUT_MS = 5_000;
const MARK_STATEMENT_TIMEOUT_MS = 15_000;
const PROBE_STATEMENT_TIMEOUT_MS = 5_000;
const BACKLOG_STATEMENT_TIMEOUT_MS = 5_000;
/** The re-embed backlog count stops here (exported value = "at least"): bounds the scan. */
export const KB_BACKLOG_COUNT_CAP = 100_000;

/** One batch of the set-based marking: pages marked, keyset cursor, pass complete. */
export interface MarkBatch {
  marked: number;
  last: string | null;
  done: boolean;
}

/** A chunk the embed step's tick probe sends to the port (tenant for the budget and the spend cap). */
export interface ProbeChunk {
  tenantId: string;
  breadcrumb: string;
  text: string;
}

export interface StoredEmbedding {
  id: string;
  contentHash: string;
  vector: number[];
  model: string;
  dimensions: number;
}

/** Millisecond of `index_last_attempt_at` that marks an embed-step failure (see `heldPage`). */
const EMBED_FAILURE_MS = 999;
/** One reading of the database clock, so the marker arithmetic never mixes two instants. */
const FAILURE_AT_EMBED = Prisma.sql`(SELECT date_trunc('second', x.t) + interval '999 milliseconds' FROM (SELECT ${NOW_UTC} AS t) x)`;
const FAILURE_AT_OTHER = Prisma.sql`(SELECT date_trunc('second', x.t) + LEAST(x.t - date_trunc('second', x.t), interval '998 milliseconds') FROM (SELECT ${NOW_UTC} AS t) x)`;

/** The current UTC day of the database clock (the budget day, C5). */
export const UTC_TODAY = Prisma.sql`(${NOW_UTC}::date)`;

/** Chunk alias `c`: no embedding, or one of another model or dimensions than the target (BR-01). */
function chunkNeedsEmbedding(t: EmbeddingTarget): Prisma.Sql {
  return Prisma.sql`(c.embedding IS NULL OR c.embedding_model IS DISTINCT FROM ${t.model}::text OR c.embedding_dim IS DISTINCT FROM ${t.dimensions}::int)`;
}

/**
 * Page alias `p`: the tenant reached its daily budget today (or is in `pausedTenants`), the chunks are at
 * the page revision and still need embedding, AND either
 * - attempts = 0 and the chunk write already ran for the CURRENT mark (`index_last_attempt_at =
 *   index_dirty_at`: while attempts are 0 the backoff ignores that column, and the sweeper stamps it
 *   with the mark it wrote for, `markChunksWritten`); a newer mark (edit, rename or move cascade, which
 *   also resets attempts to 0) no longer matches, so the page stays selectable and its chunk text and
 *   breadcrumbs refresh; or
 * - 0 < attempts < cap and the last failure was an EMBED failure (the chunk write of this mark had
 *   succeeded): its only blocker now is the exhausted budget (no churn every tick, out of the oldest
 *   age). A last failure of the chunk write is never held, so the page is retried after its backoff
 *   and its text refreshes. Exhausted pages (attempts at the cap) are never held.
 *
 * Which path failed is the millisecond of `index_last_attempt_at` (no extra column): `recordFailure`
 * writes millisecond EMBED_FAILURE_MS (999) for an embed failure and clamps every other failure to at
 * most 998 (the backoff moves by under one second).
 *
 * Two-valued (`COALESCE(..., false)`): a never-stamped page (`index_last_attempt_at` NULL) makes the
 * comparisons NULL, and `NOT NULL` would drop it from the candidates and from the oldest age.
 */
function heldPage(h: HeldSpec, maxAttempts: number): Prisma.Sql {
  const spent = Prisma.sql`EXISTS (SELECT 1 FROM kb_tenant_settings s
                 WHERE s.tenant_id = p.tenant_id AND s.embeddings_enabled = true
                   AND s.embed_day = ${UTC_TODAY} AND s.embed_chunks_day >= ${h.budget}::int)`;
  const blocked = h.pausedTenants?.length ? Prisma.sql`(${spent} OR p.tenant_id = ANY(${[...h.pausedTenants]}::text[]))` : spent;
  return Prisma.sql`COALESCE((p.deleted_at IS NULL
    AND ${blocked}
    AND ((p.index_attempts = 0 AND p.index_last_attempt_at = p.index_dirty_at)
         OR (p.index_attempts > 0 AND p.index_attempts < ${maxAttempts}::int)
             AND (EXTRACT(MILLISECONDS FROM p.index_last_attempt_at)::int % 1000) = ${Prisma.raw(String(EMBED_FAILURE_MS))})
    AND NOT EXISTS (SELECT 1 FROM kb_chunks c WHERE c.tenant_id = p.tenant_id AND c.page_id = p.id AND c.page_revision <> p.revision)
    AND EXISTS (SELECT 1 FROM kb_chunks c WHERE c.tenant_id = p.tenant_id AND c.page_id = p.id AND ${chunkNeedsEmbedding(h)})), false)`;
}

interface PageRow {
  id: string;
  tenant_id: string;
  space_id: string;
  title: string;
  content_md: string;
  revision: number;
  deleted_at: Date | null;
  index_dirty_at: string | null;
  kind: "company" | "project" | "personal";
  project_name: string | null;
}

const PAGE_SELECT = Prisma.sql`
  SELECT p.id, p.tenant_id, p.space_id, p.title, p.content_md, p.revision, p.deleted_at,
         p.index_dirty_at::text AS index_dirty_at, s.kind::text AS kind, pr.name AS project_name
    FROM kb_pages p
    JOIN kb_spaces s ON s.id = p.space_id AND s.tenant_id = p.tenant_id
    LEFT JOIN projects pr ON pr.id = s.project_id AND pr.tenant_id = s.tenant_id`;

function toPage(r: PageRow): IndexPage {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    spaceId: r.space_id,
    title: r.title,
    contentMd: r.content_md,
    revision: r.revision,
    deletedAt: r.deleted_at,
    indexDirtyAt: r.index_dirty_at,
    spaceKind: r.kind,
    projectName: r.project_name,
  };
}

/**
 * Prisma access of the chunk writer (ALY-43 D-40). Raw SQL only: `tsv` and `embedding` are
 * `Unsupported` columns, and the generated `tsv` is never written. No business rule lives here.
 * Every statement on `kb_chunks` carries the tenant predicate.
 */
@Injectable()
export class KbChunksRepository {
  /**
   * Candidate pages: dirty, under the attempts cap, backoff elapsed (attempts 0 has no backoff: the
   * core resets it on re-marking). At most `perTenant` per tenant (live pages first, then trashed ones,
   * each oldest dirty first), then ordered by rank within the tenant and age, which interleaves tenants
   * round-robin, cut at `perTick` (D-42).
   *
   * Live before trashed (ALY-54): a trash marks its whole subtree dirty (AC-05), and a large one
   * must not take a tenant's slots ahead of later saves (the ~60 s bound of BR-04 / D-02). Trashed pages
   * are already hidden from search, so their chunk removal waits for ticks where the tenant has fewer
   * than `perTenant` live dirty pages.
   */
  async listCandidates(db: KbPagesDb, options: CandidateOptions, held: HeldSpec | null = null): Promise<IndexCandidate[]> {
    // Held pages (ALY-48 AC-03) are left out until the budget day changes; they count no attempt.
    const notHeld = held ? Prisma.sql`AND NOT ${heldPage(held, options.maxAttempts)}` : Prisma.empty;
    const rows = await db.$queryRaw<Array<{ tenant_id: string; id: string }>>(Prisma.sql`
      WITH eligible AS (
        SELECT p.tenant_id, p.id, p.index_dirty_at,
               row_number() OVER (PARTITION BY p.tenant_id ORDER BY (p.deleted_at IS NOT NULL) ASC, p.index_dirty_at ASC, p.id ASC) AS rn
          FROM kb_pages p
         WHERE p.index_dirty_at IS NOT NULL
           AND p.index_attempts < ${options.maxAttempts}::int
           AND (p.index_attempts = 0
                OR p.index_last_attempt_at IS NULL
                OR p.index_last_attempt_at
                   + make_interval(secs => LEAST(${options.backoffBaseSeconds}::float8 * power(2, p.index_attempts - 1), ${options.backoffCapSeconds}::float8))
                   <= ${NOW_UTC})
           ${notHeld}
      )
      SELECT tenant_id, id
        FROM eligible
       WHERE rn <= ${options.perTenant}::int
       ORDER BY rn ASC, index_dirty_at ASC, tenant_id ASC, id ASC
       LIMIT ${options.perTick}::int`);
    return rows.map((r) => ({ tenantId: r.tenant_id, pageId: r.id }));
  }

  /** Unlocked read (the chunker runs outside every lock). `null` when the page does not exist. */
  async readPage(db: KbPagesDb, tenantId: string, pageId: string): Promise<IndexPage | null> {
    const rows = await db.$queryRaw<PageRow[]>(Prisma.sql`${PAGE_SELECT} WHERE p.tenant_id = ${tenantId} AND p.id = ${pageId}`);
    return rows[0] ? toPage(rows[0]) : null;
  }

  /**
   * Takes the locks of the page in the order trash restore uses (advisory page key, then the row
   * `FOR NO KEY UPDATE`, the lock every save takes) and reads it. `null` when the page does not exist
   * any more. A wait longer than `lockTimeoutMs` raises SQLSTATE 55P03; a statement longer than
   * `statementTimeoutMs` is cancelled (57014). Both are transaction local.
   */
  async lockAndLoadPage(
    db: KbPagesDb,
    tenantId: string,
    pageId: string,
    timeouts: { lockTimeoutMs: number; statementTimeoutMs: number },
  ): Promise<IndexPage | null> {
    await db.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${`${Math.trunc(timeouts.lockTimeoutMs)}ms`}, true)`);
    await db.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${Math.trunc(timeouts.statementTimeoutMs)}ms`}, true)`);
    await db.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${pageLockKey(pageId)}::text, 0))`);
    const rows = await db.$queryRaw<PageRow[]>(
      Prisma.sql`${PAGE_SELECT} WHERE p.tenant_id = ${tenantId} AND p.id = ${pageId} FOR NO KEY UPDATE OF p`,
    );
    return rows[0] ? toPage(rows[0]) : null;
  }

  /** Titles of the ancestors, root first, bounded at `KB_SUBTREE_MAX_DEPTH` levels. */
  async ancestorTitles(db: KbPagesDb, tenantId: string, pageId: string): Promise<string[]> {
    const rows = await db.$queryRaw<Array<{ title: string }>>(Prisma.sql`
      WITH RECURSIVE up(id, parent_id, title, depth) AS (
        SELECT p.id, p.parent_id, p.title, 0
          FROM kb_pages p WHERE p.tenant_id = ${tenantId} AND p.id = ${pageId}
        UNION ALL
        SELECT a.id, a.parent_id, a.title, u.depth + 1
          FROM kb_pages a JOIN up u ON a.id = u.parent_id
         WHERE a.tenant_id = ${tenantId} AND u.depth < ${KB_SUBTREE_MAX_DEPTH}
      )
      SELECT title FROM up WHERE depth > 0 ORDER BY depth DESC`);
    return rows.map((r) => r.title);
  }

  async listChunks(db: KbPagesDb, tenantId: string, pageId: string): Promise<ExistingChunk[]> {
    const rows = await db.$queryRaw<
      Array<{ id: string; ordinal: number; content_hash: string; page_revision: number; heading_path: string[]; heading_index: number | null }>
    >(Prisma.sql`
      SELECT id, ordinal, content_hash, page_revision, COALESCE(heading_path, ARRAY[]::text[]) AS heading_path, heading_index
        FROM kb_chunks
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} ORDER BY ordinal ASC`);
    return rows.map((r) => ({
      id: r.id,
      ordinal: r.ordinal,
      contentHash: r.content_hash.trim(),
      pageRevision: r.page_revision,
      headingPath: r.heading_path,
      headingIndex: r.heading_index,
    }));
  }

  async deleteChunks(db: KbPagesDb, tenantId: string, pageId: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return db.$executeRaw(Prisma.sql`
      DELETE FROM kb_chunks WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND id = ANY(${[...ids]}::text[])`);
  }

  async deleteAllChunks(db: KbPagesDb, tenantId: string, pageId: string): Promise<number> {
    return db.$executeRaw(Prisma.sql`DELETE FROM kb_chunks WHERE tenant_id = ${tenantId} AND page_id = ${pageId}`);
  }

  /**
   * Moves rows to a free, negative ordinal (`-1 - ordinal`) so the final ordinals can be written
   * without meeting a row that still holds them (UNIQUE(page_id, ordinal) is not deferrable).
   */
  async parkChunks(db: KbPagesDb, tenantId: string, pageId: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return db.$executeRaw(Prisma.sql`
      UPDATE kb_chunks SET ordinal = -1 - ordinal
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND id = ANY(${[...ids]}::text[])`);
  }

  /**
   * Writes the final ordinal, page revision, heading path and heading index of kept rows (only the rows
   * passed in). Never the text, breadcrumb, content hash or embedding: a kept row is never re-embedded.
   * The path travels as JSON text per row (a text[] of arrays cannot be unnested), as in `insertChunks`.
   */
  async updateChunks(db: KbPagesDb, tenantId: string, pageId: string, rows: readonly ChunkRowUpdate[]): Promise<number> {
    if (rows.length === 0) return 0;
    return db.$executeRaw(Prisma.sql`
      UPDATE kb_chunks c
         SET ordinal = v.ordinal, page_revision = v.page_revision,
             heading_path = ARRAY(SELECT jsonb_array_elements_text(v.heading_path::jsonb)), heading_index = v.heading_index
        FROM unnest(${rows.map((r) => r.id)}::text[], ${rows.map((r) => r.ordinal)}::int[], ${rows.map((r) => r.pageRevision)}::int[],
                    ${rows.map((r) => JSON.stringify(r.headingPath))}::text[], ${rows.map((r) => r.headingIndex)}::int[])
             AS v(id, ordinal, page_revision, heading_path, heading_index)
       WHERE c.id = v.id AND c.tenant_id = ${tenantId} AND c.page_id = ${pageId}`);
  }

  /** Inserts new chunks with a null embedding (the vector step fills it later). */
  async insertChunks(
    db: KbPagesDb,
    page: { tenantId: string; spaceId: string; pageId: string },
    drafts: readonly ChunkDraft[],
    pageRevision: number,
  ): Promise<number> {
    let total = 0;
    // Chunk text is never capped: keep each statement bounded in the number of rows.
    for (let i = 0; i < drafts.length; i += INSERT_BATCH) {
      const part = drafts.slice(i, i + INSERT_BATCH);
      total += await db.$executeRaw(Prisma.sql`
        INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, heading_path, heading_index, breadcrumb, text, content_hash, page_revision)
        SELECT gen_random_uuid()::text, ${page.tenantId}, ${page.spaceId}, ${page.pageId}, v.ordinal,
               ARRAY(SELECT jsonb_array_elements_text(v.heading_path::jsonb)), v.heading_index,
               v.breadcrumb, v.text, v.content_hash, ${pageRevision}::int
          FROM unnest(${part.map((d) => d.ordinal)}::int[], ${part.map((d) => JSON.stringify(d.headingPath))}::text[],
                      ${part.map((d) => d.headingIndex)}::int[],
                      ${part.map((d) => d.breadcrumb)}::text[], ${part.map((d) => d.text)}::text[],
                      ${part.map((d) => d.contentHash)}::text[])
               AS v(ordinal, heading_path, heading_index, breadcrumb, text, content_hash)`);
    }
    return total;
  }

  /**
   * Compare-and-clear: clears the flag only when it still equals the value that was read (compared as
   * the database text of the column, so no timezone or precision conversion is involved) and the page
   * is still at the indexed revision. `false` means "left dirty" (a newer mark or edit exists).
   */
  async clearDirty(db: KbPagesDb, args: { tenantId: string; pageId: string; dirtyAt: string; revision: number }): Promise<boolean> {
    const n = await db.$executeRaw(Prisma.sql`
      UPDATE kb_pages
         SET index_dirty_at = NULL, index_attempts = 0, index_last_attempt_at = NULL
       WHERE tenant_id = ${args.tenantId} AND id = ${args.pageId}
         AND index_dirty_at::text = ${args.dirtyAt} AND revision = ${args.revision}`);
    return n === 1;
  }

  /**
   * Failure path: one more attempt, stamped now (millisecond 999 for an embed failure, at most 998
   * otherwise, see `heldPage`); returns the attempts after it (null when the page is clean or gone).
   */
  async recordFailure(db: KbPagesDb, args: { tenantId: string; pageId: string; embed?: boolean }): Promise<number | null> {
    const rows = await db.$queryRaw<Array<{ index_attempts: number }>>(Prisma.sql`
      UPDATE kb_pages
         SET index_attempts = index_attempts + 1, index_last_attempt_at = ${args.embed ? FAILURE_AT_EMBED : FAILURE_AT_OTHER}
       WHERE tenant_id = ${args.tenantId} AND id = ${args.pageId} AND index_dirty_at IS NOT NULL
       RETURNING index_attempts`);
    return rows[0]?.index_attempts ?? null;
  }

  /** Non-retryable failure: attempts jump to the cap in one statement, so selection never returns the page. */
  async failClosed(db: KbPagesDb, args: { tenantId: string; pageId: string; maxAttempts: number }): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      UPDATE kb_pages
         SET index_attempts = ${args.maxAttempts}::int, index_last_attempt_at = ${NOW_UTC}
       WHERE tenant_id = ${args.tenantId} AND id = ${args.pageId} AND index_dirty_at IS NOT NULL`);
  }

  /**
   * Held pages (when `held` is given) are excluded from the oldest age and counted apart (ALY-48 AC-03).
   * The oldest age covers LIVE dirty pages only (ALY-54): trashed pages wait behind a tenant's live
   * ones (`listCandidates`) and are hidden from search, so they must not raise `KB_INDEX_LAGGING`; they stay
   * counted in `dirty` and `exhausted`.
   */
  async dirtyStats(db: KbPagesDb, maxAttempts: number, held: HeldSpec | null = null): Promise<DirtyStats> {
    const isHeld = held ? heldPage(held, maxAttempts) : Prisma.sql`FALSE`;
    const rows = await db.$queryRaw<Array<{ age: number | null; dirty: number; exhausted: number; held: number }>>(Prisma.sql`
      SELECT EXTRACT(EPOCH FROM (${NOW_UTC} - MIN(p.index_dirty_at) FILTER (WHERE p.index_attempts < ${maxAttempts}::int AND NOT ${isHeld} AND p.deleted_at IS NULL)))::float8 AS age,
             COUNT(*)::int AS dirty,
             COUNT(*) FILTER (WHERE p.index_attempts >= ${maxAttempts}::int)::int AS exhausted,
             COUNT(*) FILTER (WHERE ${isHeld})::int AS held
        FROM kb_pages p WHERE p.index_dirty_at IS NOT NULL`);
    const r = rows[0];
    return {
      oldestAgeSeconds: r?.age === null || r?.age === undefined ? null : Math.max(0, Number(r.age)),
      dirtyPages: Number(r?.dirty ?? 0),
      exhaustedPages: Number(r?.exhausted ?? 0),
      heldPages: Number(r?.held ?? 0),
    };
  }

  /** Chunks of the page that need embedding for the target (BR-01), in ordinal order. */
  async listChunksNeedingEmbedding(db: KbPagesDb, tenantId: string, pageId: string, target: EmbeddingTarget): Promise<ChunkToEmbed[]> {
    const rows = await db.$queryRaw<Array<{ id: string; content_hash: string; breadcrumb: string; text: string }>>(Prisma.sql`
      SELECT c.id, c.content_hash, c.breadcrumb, c.text FROM kb_chunks c
       WHERE c.tenant_id = ${tenantId} AND c.page_id = ${pageId} AND ${chunkNeedsEmbedding(target)}
       ORDER BY c.ordinal ASC`);
    return rows.map((r) => ({ id: r.id, contentHash: r.content_hash.trim(), breadcrumb: r.breadcrumb, text: r.text }));
  }

  async countChunksNeedingEmbedding(db: KbPagesDb, tenantId: string, pageId: string, target: EmbeddingTarget): Promise<number> {
    const rows = await db.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS n FROM kb_chunks c
       WHERE c.tenant_id = ${tenantId} AND c.page_id = ${pageId} AND ${chunkNeedsEmbedding(target)}`);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * tx1 kept the flag for the embed step: stamps "chunks written for this mark" (`index_last_attempt_at
   * = index_dirty_at`, see `heldPage`). Only while attempts are 0, so the backoff is never touched.
   */
  async markChunksWritten(db: KbPagesDb, args: { tenantId: string; pageId: string; dirtyAt: string }): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      UPDATE kb_pages SET index_last_attempt_at = index_dirty_at
       WHERE tenant_id = ${args.tenantId} AND id = ${args.pageId} AND index_dirty_at::text = ${args.dirtyAt} AND index_attempts = 0`);
  }

  /**
   * ONE update writing vector, model, dims and `embedded_at` (ALY-48 AC-01). A row is written only
   * when it still has the content hash that was embedded and the tenant has not disabled embeddings
   * meanwhile (no vector is written back after a disable). Returns the rows written.
   */
  async storeEmbeddings(db: KbPagesDb, tenantId: string, pageId: string, rows: readonly StoredEmbedding[]): Promise<number> {
    if (rows.length === 0) return 0;
    return db.$executeRaw(Prisma.sql`
      UPDATE kb_chunks c
         SET embedding = v.vec::vector, embedding_model = v.model, embedding_dim = v.dim, embedded_at = ${NOW_UTC}
        FROM unnest(${rows.map((r) => r.id)}::text[], ${rows.map((r) => r.contentHash)}::text[],
                    ${rows.map((r) => `[${r.vector.join(",")}]`)}::text[], ${rows.map((r) => r.model)}::text[],
                    ${rows.map((r) => r.dimensions)}::int[])
             AS v(id, content_hash, vec, model, dim)
       WHERE c.tenant_id = ${tenantId} AND c.page_id = ${pageId} AND c.id = v.id
         AND c.content_hash::text = v.content_hash
         AND NOT EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = c.tenant_id AND s.embeddings_enabled = false)`);
  }

  /**
   * One chunk for the embed step's tick probe (ALY-48.3, C8): the first live chunk at its
   * page's revision, of a tenant whose embeddings are not disabled, in primary-key order (an index scan
   * that stops at the first match). Any chunk serves: the probe only classifies the model the port
   * answers with (it never stores the vector). The statement time is bounded locally (the caller's short
   * transaction). `null` when kb has no such chunk.
   */
  async findProbeChunk(db: KbPagesDb): Promise<ProbeChunk | null> {
    await db.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${PROBE_STATEMENT_TIMEOUT_MS}ms`}, true)`);
    const rows = await db.$queryRaw<Array<{ tenant_id: string; breadcrumb: string; text: string }>>(Prisma.sql`
      SELECT c.tenant_id, c.breadcrumb, c.text FROM kb_chunks c
        JOIN kb_pages p ON p.tenant_id = c.tenant_id AND p.id = c.page_id
       WHERE p.deleted_at IS NULL AND c.page_revision = p.revision
         AND NOT EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = c.tenant_id AND s.embeddings_enabled = false)
       ORDER BY c.id
       LIMIT 1`);
    const r = rows[0];
    return r ? { tenantId: r.tenant_id, breadcrumb: r.breadcrumb, text: r.text } : null;
  }

  /**
   * Re-embed backlog (ALY-48 D-114): chunks of live pages of enabled tenants that are not
   * embedded at the persisted target, counted over a LIMITed subquery (at most KB_BACKLOG_COUNT_CAP;
   * the cap means "at least"). Statement time bounded locally by the caller's short transaction.
   */
  async countReembedBacklog(db: KbPagesDb, target: EmbeddingTarget): Promise<number> {
    await db.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${BACKLOG_STATEMENT_TIMEOUT_MS}ms`}, true)`);
    const rows = await db.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS n FROM (
        SELECT 1 FROM kb_chunks c
          JOIN kb_pages p ON p.tenant_id = c.tenant_id AND p.id = c.page_id
         WHERE p.deleted_at IS NULL AND ${chunkNeedsEmbedding(target)}
           AND NOT EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = c.tenant_id AND s.embeddings_enabled = false)
         LIMIT ${KB_BACKLOG_COUNT_CAP}::int
      ) backlog`);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * Set-based marking (ALY-48 AC-04, C6), ONE bounded batch: up to `limit` live pages of
   * enabled tenants (no settings row, or `embeddings_enabled = true`), optionally one tenant, with a
   * chunk needing embedding for the target, after the keyset cursor (`kb_pages.id`, primary key order).
   * Only pages whose flag is clear are touched (idempotent; a pending mark and its attempts are kept).
   * The page lock wait and the statement time are bounded locally (the caller's short transaction).
   * `done` when the batch was not full (the pass is complete); `last` is the cursor of the next batch.
   */
  async markPagesNeedingEmbedding(
    db: KbPagesDb,
    args: EmbeddingTarget & { tenantId?: string; after?: string | null; limit?: number },
  ): Promise<MarkBatch> {
    const limit = args.limit ?? KB_MARK_BATCH_PAGES;
    const tenant = args.tenantId ? Prisma.sql`AND p.tenant_id = ${args.tenantId}` : Prisma.empty;
    const after = args.after ? Prisma.sql`AND p.id > ${args.after}::text` : Prisma.empty;
    await db.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${`${MARK_LOCK_TIMEOUT_MS}ms`}, true)`);
    await db.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${MARK_STATEMENT_TIMEOUT_MS}ms`}, true)`);
    const rows = await db.$queryRaw<Array<{ marked: number; selected: number; last_id: string | null }>>(Prisma.sql`
      WITH batch AS (
        SELECT p.tenant_id, p.id FROM kb_pages p
         WHERE p.index_dirty_at IS NULL AND p.deleted_at IS NULL ${tenant} ${after}
           AND NOT EXISTS (SELECT 1 FROM kb_tenant_settings s WHERE s.tenant_id = p.tenant_id AND s.embeddings_enabled = false)
           AND EXISTS (SELECT 1 FROM kb_chunks c WHERE c.tenant_id = p.tenant_id AND c.page_id = p.id AND ${chunkNeedsEmbedding(args)})
         ORDER BY p.id
         LIMIT ${limit}::int
      ), marked AS (
        UPDATE kb_pages p SET index_dirty_at = ${NOW_UTC}, index_attempts = 0
          FROM batch b
         WHERE p.tenant_id = b.tenant_id AND p.id = b.id AND p.index_dirty_at IS NULL
        RETURNING p.id
      )
      SELECT (SELECT COUNT(*)::int FROM marked) AS marked, (SELECT COUNT(*)::int FROM batch) AS selected,
             (SELECT b.id FROM batch b ORDER BY b.id DESC LIMIT 1) AS last_id`);
    const r = rows[0];
    const selected = Number(r?.selected ?? 0);
    return { marked: Number(r?.marked ?? 0), last: r?.last_id ?? null, done: selected < limit };
  }
}

const INSERT_BATCH = 100;
