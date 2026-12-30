import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { NOW_UTC } from "../versions/kb-time.js";

export type KbAttachmentDb = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

export interface KbAttachmentRecord {
  id: string;
  tenantId: string;
  pageId: string;
  status: "pending" | "ready";
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string | null;
  stagingKey: string | null;
  storageKey: string | null;
  tokenExpiresAt: Date | null;
  /** The staging token's lifetime has passed (database clock). */
  expired: boolean;
  createdBy: string;
  /** Display name, sanitized at upload; only ever used in a download disposition. */
  filename: string;
}

interface RawAttachment {
  id: string;
  tenant_id: string;
  page_id: string;
  status: "pending" | "ready";
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sha256: string | null;
  staging_key: string | null;
  storage_key: string | null;
  token_expires_at: Date | null;
  expired: boolean;
  created_by: string;
  filename: string;
}

/** Candidate of the 30-day orphan sweep (prefilter only). */
export interface KbOrphanCandidate {
  id: string;
  tenantId: string;
  pageId: string;
  /** `created_at` as the database printed it (keyset cursor, full precision). */
  createdAtText: string;
}

/** Row of a sweeper pick: ids only (objects are derived from them). */
export interface KbSweepCandidate {
  id: string;
  tenantId: string;
  pageId: string;
  /** Pending rows: older than the token lifetime, so the row itself may go. */
  rowExpired: boolean;
}

const COLUMNS = Prisma.raw(`id, tenant_id, page_id, status::text AS status, mime_type, size_bytes, width, height, sha256,
  staging_key, storage_key, token_expires_at, created_by, filename,
  (token_expires_at IS NOT NULL AND token_expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')) AS expired`);

function toRecord(row: RawAttachment): KbAttachmentRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    pageId: row.page_id,
    status: row.status,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    sha256: row.sha256,
    stagingKey: row.staging_key,
    storageKey: row.storage_key,
    tokenExpiresAt: row.token_expires_at,
    expired: row.expired === true,
    createdBy: row.created_by,
    filename: row.filename,
  };
}

/** One key per tenant for the quota lock; namespaced so it never meets a space id, a page lock or a sweeper key. */
export function attachmentQuotaLockKey(tenantId: string): string {
  return `kb:attachment-quota:${tenantId}`;
}

/** Prisma queries only (module pattern). Every statement is tenant scoped. Nothing here touches storage. */
@Injectable()
export class KbAttachmentsRepository {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, options: { timeoutMs?: number } = {}): Promise<T> {
    return this.prisma.$transaction(fn, { timeout: options.timeoutMs ?? 10_000 });
  }

  /** First statement of the quota transaction: a bounded wait for the tenant lock (55P03 when exceeded). */
  async setLockTimeout(tx: KbAttachmentDb, value: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${value}, true)`);
  }

  /** Per-tenant transaction advisory lock of the quota (D-126): sums are read and the row inserted under it. */
  async lockTenantQuota(tx: KbAttachmentDb, tenantId: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${attachmentQuotaLockKey(tenantId)}::text, 0))`);
  }

  /** SUM(size_bytes) of the tenant's pending and ready attachments, personal spaces included. */
  async sumTenantBytes(tx: KbAttachmentDb, tenantId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ bytes: number }>>(Prisma.sql`
      SELECT COALESCE(SUM(size_bytes), 0)::float8 AS bytes FROM kb_attachments WHERE tenant_id = ${tenantId}`);
    return Number(rows[0]?.bytes ?? 0);
  }

  /** Non-locking read of the tenant sum (the copy's cheap pre-check; the locked sum stays the authority). */
  peekTenantBytes(tenantId: string): Promise<number> {
    return this.sumTenantBytes(this.prisma, tenantId);
  }

  /** Non-locking read of a member's personal sum (the copy's cheap pre-check). */
  peekPersonalBytes(tenantId: string, ownerUserId: string): Promise<number> {
    return this.sumPersonalBytes(this.prisma, tenantId, ownerUserId);
  }

  /** The same sum over the attachments of pages in the member's personal space. */
  async sumPersonalBytes(tx: KbAttachmentDb, tenantId: string, ownerUserId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ bytes: number }>>(Prisma.sql`
      SELECT COALESCE(SUM(a.size_bytes), 0)::float8 AS bytes
        FROM kb_attachments a
        JOIN kb_pages p ON p.id = a.page_id AND p.tenant_id = a.tenant_id
        JOIN kb_spaces s ON s.id = p.space_id AND s.tenant_id = p.tenant_id
       WHERE a.tenant_id = ${tenantId} AND s.kind = 'personal' AND s.owner_user_id = ${ownerUserId}`);
    return Number(rows[0]?.bytes ?? 0);
  }

  /** Attachments that count toward the per-page cap: ready ones and pending ones whose token is still live (tombstones do not). */
  async countPageAttachments(tx: KbAttachmentDb, tenantId: string, pageId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM kb_attachments
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId}
         AND (status = 'ready'::"KbAttachmentStatus" OR token_expires_at > ${NOW_UTC})`);
    return rows[0]?.n ?? 0;
  }

  /**
   * Pending bytes of one creator whose rows may still hold a staging object: every pending row
   * younger than the token lifetime, tombstones (discarded uploads) included.
   */
  async sumCreatorPendingBytes(tx: KbAttachmentDb, tenantId: string, createdBy: string, lifetimeSeconds: number): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ bytes: number }>>(Prisma.sql`
      SELECT COALESCE(SUM(size_bytes), 0)::float8 AS bytes FROM kb_attachments
       WHERE tenant_id = ${tenantId} AND created_by = ${createdBy} AND status = 'pending'::"KbAttachmentStatus"
         AND created_at > ${NOW_UTC} - (${lifetimeSeconds}::int * interval '1 second')`);
    return Number(rows[0]?.bytes ?? 0);
  }

  /**
   * Deletes pending rows of the TENANT that are older than the longest token lifetime (no staging
   * object can appear any more), at most `limit`, rows of the given page first, skipping rows
   * another transaction holds. Runs under the tenant advisory lock of the reserve
   * transaction. Returns each row's own page id so the caller removes the derived objects (built
   * from the row's own tenant and page) after the commit.
   */
  async deleteStalePending(
    tx: KbAttachmentDb,
    input: { tenantId: string; pageId: string; olderThanSeconds: number; limit: number },
  ): Promise<Array<{ id: string; pageId: string }>> {
    const rows = await tx.$queryRaw<Array<{ id: string; page_id: string }>>(Prisma.sql`
      WITH doomed AS (
        SELECT id FROM kb_attachments
         WHERE tenant_id = ${input.tenantId} AND status = 'pending'::"KbAttachmentStatus"
           AND created_at <= ${NOW_UTC} - (${input.olderThanSeconds}::int * interval '1 second')
         ORDER BY (page_id = ${input.pageId}) DESC, created_at
         LIMIT ${input.limit}
         FOR UPDATE SKIP LOCKED)
      DELETE FROM kb_attachments a USING doomed WHERE a.id = doomed.id AND a.tenant_id = ${input.tenantId}
      RETURNING a.id, a.page_id`);
    return rows.map((r) => ({ id: r.id, pageId: r.page_id }));
  }

  /**
   * Discard without losing the quota accounting: the row stays `pending` with its token marked
   * expired (a tombstone) until the stale cleanup or the .13 sweeper removes it after the token
   * lifetime. Only a pending row changes.
   */
  async tombstonePending(tenantId: string, id: string): Promise<boolean> {
    const n = await this.prisma.$executeRaw(Prisma.sql`
      UPDATE kb_attachments SET token_expires_at = ${NOW_UTC}
       WHERE id = ${id} AND tenant_id = ${tenantId} AND status = 'pending'::"KbAttachmentStatus"`);
    return n > 0;
  }

  async insertPending(
    tx: KbAttachmentDb,
    input: {
      id: string;
      tenantId: string;
      pageId: string;
      stagingKey: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      createdBy: string;
      tokenTtlSeconds: number;
    },
  ): Promise<KbAttachmentRecord> {
    const rows = await tx.$queryRaw<RawAttachment[]>(Prisma.sql`
      INSERT INTO kb_attachments
        (id, tenant_id, page_id, staging_key, filename, mime_type, size_bytes, status, token_expires_at, created_by, created_at)
      VALUES
        (${input.id}, ${input.tenantId}, ${input.pageId}, ${input.stagingKey}, ${input.filename}, ${input.mimeType},
         ${input.sizeBytes}, 'pending'::"KbAttachmentStatus",
         ${NOW_UTC} + (${input.tokenTtlSeconds}::int * interval '1 second'), ${input.createdBy}, ${NOW_UTC})
      RETURNING ${COLUMNS}`);
    return toRecord(rows[0]);
  }

  async findById(tenantId: string, id: string): Promise<KbAttachmentRecord | null> {
    const rows = await this.prisma.$queryRaw<RawAttachment[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM kb_attachments WHERE id = ${id} AND tenant_id = ${tenantId}`);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Rows of the tenant among `ids` (any page, any status): the copy decides what it can duplicate (ALY-42.21). */
  async findByIds(tenantId: string, ids: readonly string[]): Promise<KbAttachmentRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.$queryRaw<RawAttachment[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM kb_attachments
       WHERE tenant_id = ${tenantId} AND id = ANY(${[...ids]}::text[])`);
    return rows.map(toRecord);
  }

  /**
   * Inserts the duplicate of a READY attachment as its own ready row (never shared with the source,
   * so purging the source leaves it intact). Runs on the copy transaction after the page row and under
   * the tenant quota lock; the object was copied before the transaction.
   */
  async insertReadyCopy(
    tx: KbAttachmentDb,
    input: {
      id: string;
      tenantId: string;
      pageId: string;
      storageKey: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
      width: number | null;
      height: number | null;
      createdBy: string;
    },
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO kb_attachments
        (id, tenant_id, page_id, storage_key, staging_key, filename, mime_type, size_bytes, sha256, width, height,
         status, token_expires_at, created_by, created_at)
      VALUES
        (${input.id}, ${input.tenantId}, ${input.pageId}, ${input.storageKey}, NULL, ${input.filename}, ${input.mimeType},
         ${input.sizeBytes}, ${input.sha256}, ${input.width}, ${input.height},
         'ready'::"KbAttachmentStatus", NULL, ${input.createdBy}, ${NOW_UTC})`);
  }

  /**
   * pending -> ready, conditional on the row still being pending AND its token not expired (a tombstone
   * or an expired row never becomes ready; a second complete, the sweeper or a purge may also have got
   * there first). `null` means the transition did not happen.
   */
  async markReady(
    tenantId: string,
    id: string,
    input: { storageKey: string; sha256: string; width: number | null; height: number | null },
  ): Promise<KbAttachmentRecord | null> {
    const rows = await this.prisma.$queryRaw<RawAttachment[]>(Prisma.sql`
      UPDATE kb_attachments
         SET status = 'ready'::"KbAttachmentStatus", storage_key = ${input.storageKey}, sha256 = ${input.sha256},
             width = ${input.width}, height = ${input.height}, token_expires_at = NULL
       WHERE id = ${id} AND tenant_id = ${tenantId} AND status = 'pending'::"KbAttachmentStatus"
         AND token_expires_at > ${NOW_UTC}
      RETURNING ${COLUMNS}`);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Deletes a PENDING row (never a ready one); returns whether it was deleted. */
  async deletePending(tenantId: string, id: string): Promise<boolean> {
    const n = await this.prisma.$executeRaw(Prisma.sql`
      DELETE FROM kb_attachments WHERE id = ${id} AND tenant_id = ${tenantId} AND status = 'pending'::"KbAttachmentStatus"`);
    return n > 0;
  }

  /**
   * The rows of ONE page among `ids` (tenant and page scoped): the download batch resolves ids of
   * other pages, other tenants and unknown ids to "not in the result".
   */
  async findOfPage(tenantId: string, pageId: string, ids: readonly string[]): Promise<KbAttachmentRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.$queryRaw<RawAttachment[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM kb_attachments
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND id = ANY(${[...ids]}::text[])`);
    return rows.map(toRecord);
  }

  /** Deletes a READY row (never a pending one) and returns it; `null` when it was not ready or is already gone. */
  async deleteReady(tenantId: string, id: string): Promise<KbAttachmentRecord | null> {
    const rows = await this.prisma.$queryRaw<RawAttachment[]>(Prisma.sql`
      DELETE FROM kb_attachments WHERE id = ${id} AND tenant_id = ${tenantId} AND status = 'ready'::"KbAttachmentStatus"
      RETURNING ${COLUMNS}`);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  // ----- sweeper queries (global, every row scoped by its OWN tenant; tests and operators may restrict `tenantIds`) -----

  /**
   * Pending rows (tombstones included) older than `objectAgeSeconds`, keyset by id, rows another
   * transaction holds skipped (FOR UPDATE SKIP LOCKED). `rowExpired` marks those older than
   * `rowAgeSeconds` (the staging token lifetime): only they may be deleted.
   */
  async pickPendingForSweep(
    tx: KbAttachmentDb,
    input: { after: string; limit: number; objectAgeSeconds: number; rowAgeSeconds: number; tenantIds?: readonly string[] },
  ): Promise<KbSweepCandidate[]> {
    await this.sweeperTimeout(tx);
    const scope = input.tenantIds ? Prisma.sql`AND tenant_id = ANY(${[...input.tenantIds]}::text[])` : Prisma.empty;
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; page_id: string; row_expired: boolean }>>(Prisma.sql`
      SELECT id, tenant_id, page_id,
             (created_at <= ${NOW_UTC} - (${input.rowAgeSeconds}::int * interval '1 second')) AS row_expired
        FROM kb_attachments
       WHERE status = 'pending'::"KbAttachmentStatus" AND id > ${input.after}
         AND created_at <= ${NOW_UTC} - (${input.objectAgeSeconds}::int * interval '1 second') ${scope}
       ORDER BY id LIMIT ${input.limit}
       FOR UPDATE SKIP LOCKED`);
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, pageId: r.page_id, rowExpired: r.row_expired === true }));
  }

  /**
   * Deletes the given pending rows that are STILL pending and older than `rowAgeSeconds` (re-checked
   * in the statement, rows another transaction holds skipped). Returns the ids deleted.
   */
  async deleteExpiredPending(
    tx: KbAttachmentDb,
    input: { rows: ReadonlyArray<{ id: string; tenantId: string }>; rowAgeSeconds: number },
  ): Promise<string[]> {
    await this.sweeperTimeout(tx);
    if (input.rows.length === 0) return [];
    const ids = input.rows.map((r) => r.id);
    const tenants = input.rows.map((r) => r.tenantId);
    const deleted = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH doomed AS (
        SELECT a.id, a.tenant_id FROM kb_attachments a
          JOIN (SELECT unnest(${ids}::text[]) AS id, unnest(${tenants}::text[]) AS tenant_id) c
            ON c.id = a.id AND c.tenant_id = a.tenant_id
         WHERE a.status = 'pending'::"KbAttachmentStatus"
           AND a.created_at <= ${NOW_UTC} - (${input.rowAgeSeconds}::int * interval '1 second')
         FOR UPDATE OF a SKIP LOCKED)
      DELETE FROM kb_attachments a USING doomed WHERE a.id = doomed.id AND a.tenant_id = doomed.tenant_id
      RETURNING a.id`);
    return deleted.map((r) => r.id);
  }

  /**
   * READY rows created between `minAgeSeconds` and `maxAgeSeconds` ago: a stray upload with a
   * still-valid staging token (up to the token lifetime after creation) may have recreated their
   * staging object. Keyset by id, no row lock (nothing is written).
   */
  async pickReadyForStagingSweep(
    tx: KbAttachmentDb,
    input: { after: string; limit: number; minAgeSeconds: number; maxAgeSeconds: number; tenantIds?: readonly string[] },
  ): Promise<KbSweepCandidate[]> {
    await this.sweeperTimeout(tx);
    const scope = input.tenantIds ? Prisma.sql`AND tenant_id = ANY(${[...input.tenantIds]}::text[])` : Prisma.empty;
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; page_id: string }>>(Prisma.sql`
      SELECT id, tenant_id, page_id FROM kb_attachments
       WHERE status = 'ready'::"KbAttachmentStatus" AND id > ${input.after}
         AND created_at <= ${NOW_UTC} - (${input.minAgeSeconds}::int * interval '1 second')
         AND created_at > ${NOW_UTC} - (${input.maxAgeSeconds}::int * interval '1 second') ${scope}
       ORDER BY id LIMIT ${input.limit}`);
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, pageId: r.page_id, rowExpired: false }));
  }

  /** `SET LOCAL statement_timeout` of a sweeper transaction (bounds a scan that ran away); first statement of every sweeper query. */
  private async sweeperTimeout(tx: KbAttachmentDb): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${"15s"}, true)`);
  }

  /**
   * CANDIDATES of the 30-day orphan sweep, a cheap PREFILTER only (the reference decision is made by
   * the guard's extractor, never in SQL): ready attachments created more than `ageSeconds` ago of a LIVE
   * page that was not edited within that time and has no version saved within it (an open, coalesced
   * session counts). Keyset by (created_at, id) so a cursor survives ticks; `created_at` is carried as
   * text so no sub-millisecond precision is lost. Bounded by `limit`; nothing is written or locked.
   */
  async pickOrphanCandidates(
    tx: KbAttachmentDb,
    input: {
      after: { createdAt: string; id: string } | null;
      limit: number;
      ageSeconds: number;
      tenantIds?: readonly string[];
    },
  ): Promise<KbOrphanCandidate[]> {
    await this.sweeperTimeout(tx);
    const scope = input.tenantIds ? Prisma.sql`AND a.tenant_id = ANY(${[...input.tenantIds]}::text[])` : Prisma.empty;
    const keyset = input.after
      ? Prisma.sql`AND (a.created_at, a.id) > (${input.after.createdAt}::timestamp, ${input.after.id})`
      : Prisma.empty;
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; page_id: string; created_at_text: string }>>(Prisma.sql`
      SELECT a.id, a.tenant_id, a.page_id, a.created_at::text AS created_at_text
        FROM kb_attachments a
        JOIN kb_pages p ON p.id = a.page_id AND p.tenant_id = a.tenant_id
       WHERE a.status = 'ready'::"KbAttachmentStatus"
         AND a.created_at <= ${NOW_UTC} - (${input.ageSeconds}::bigint * interval '1 second')
         AND p.deleted_at IS NULL
         AND p.updated_at <= ${NOW_UTC} - (${input.ageSeconds}::bigint * interval '1 second')
         AND NOT EXISTS (
           SELECT 1 FROM kb_page_versions v
            WHERE v.page_id = a.page_id AND v.tenant_id = a.tenant_id
              AND v.last_save_at > ${NOW_UTC} - (${input.ageSeconds}::bigint * interval '1 second'))
         ${scope} ${keyset}
       ORDER BY a.created_at, a.id LIMIT ${input.limit}`);
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, pageId: r.page_id, createdAtText: r.created_at_text }));
  }

  /** Current Markdown of a page (tenant scoped), or `null` when the page is gone. */
  async loadPageContent(tenantId: string, pageId: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ content_md: string | null }>>(Prisma.sql`
      SELECT content_md FROM kb_pages WHERE id = ${pageId} AND tenant_id = ${tenantId}`);
    return rows[0] ? (rows[0].content_md ?? "") : null;
  }

  /** One chunk of the version contents of a page (tenant scoped, version order); redacted text as stored. */
  async listVersionContents(
    tenantId: string,
    pageId: string,
    input: { afterVersion: number; limit: number },
  ): Promise<Array<{ version: number; contentMd: string }>> {
    const rows = await this.prisma.$queryRaw<Array<{ version: number; content_md: string }>>(Prisma.sql`
      SELECT version, content_md FROM kb_page_versions
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND version > ${input.afterVersion}
       ORDER BY version LIMIT ${input.limit}`);
    return rows.map((r) => ({ version: r.version, contentMd: r.content_md ?? "" }));
  }

  /**
   * Deletes the decided orphans (the reference decision was made outside, from the contents). The
   * statement re-checks the prefilter, so a save or a new version since the decision (which moves
   * `updated_at` / `last_save_at` past the cutoff) keeps the row; the page row is share-locked and
   * the attachment row locked, rows held by another transaction skipped. Returns what was deleted.
   */
  async deleteOrphanRows(
    tx: KbAttachmentDb,
    input: { rows: ReadonlyArray<{ id: string; tenantId: string }>; ageSeconds: number },
  ): Promise<Array<{ id: string; tenantId: string; pageId: string }>> {
    await this.sweeperTimeout(tx);
    if (input.rows.length === 0) return [];
    const ids = input.rows.map((r) => r.id);
    const tenants = input.rows.map((r) => r.tenantId);
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; page_id: string }>>(Prisma.sql`
      WITH cand AS (
        SELECT a.id, a.tenant_id FROM kb_attachments a
          JOIN (SELECT unnest(${ids}::text[]) AS id, unnest(${tenants}::text[]) AS tenant_id) c
            ON c.id = a.id AND c.tenant_id = a.tenant_id
          JOIN kb_pages p ON p.id = a.page_id AND p.tenant_id = a.tenant_id
         WHERE a.status = 'ready'::"KbAttachmentStatus"
           AND a.created_at <= ${NOW_UTC} - (${input.ageSeconds}::bigint * interval '1 second')
           AND p.deleted_at IS NULL
           AND p.updated_at <= ${NOW_UTC} - (${input.ageSeconds}::bigint * interval '1 second')
           AND NOT EXISTS (
             SELECT 1 FROM kb_page_versions v
              WHERE v.page_id = a.page_id AND v.tenant_id = a.tenant_id
                AND v.last_save_at > ${NOW_UTC} - (${input.ageSeconds}::bigint * interval '1 second'))
         FOR UPDATE OF a SKIP LOCKED
         FOR SHARE OF p SKIP LOCKED)
      DELETE FROM kb_attachments a USING cand WHERE a.id = cand.id AND a.tenant_id = cand.tenant_id
      RETURNING a.id, a.tenant_id, a.page_id`);
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, pageId: r.page_id }));
  }
}
