import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import type { KbPagesDb } from "../pages/kb-pages.repository.js";
import { NOW_UTC } from "./kb-time.js";

const REDACTION_BATCH = 100;
/** Batches drained in one pass; a pass that leaves rows behind is reported through `complete: false`. */
const REDACTION_MAX_BATCHES = 50;
/**
 * Passes per call: replacing a needle can recompose it from the surrounding text, so a row is
 * re-picked while it still contains the needle. Termination is the PASS BOUND (adversarial text can
 * recompose the needle repeatedly) together with the database's `old * 2.5 + 64` code point bound,
 * which the row filter below mirrors so a row that would exceed it is left alone (it then shows up
 * as `complete: false` instead of aborting the transaction).
 */
const REDACTION_MAX_PASSES = 5;
/** Application rules that justify the database bound `old * 2.5 + 64` (README of 202610111900_kb_core). */
const MAX_PLACEHOLDER_CODE_POINTS = 12;
const MIN_NEEDLE_CODE_POINTS = 8;

export type KbVersionSource = "human" | "agent" | "migration";

export interface LockedPage {
  id: string;
  spaceId: string;
  title: string;
  contentMd: string;
  version: number;
  revision: number;
  deletedAt: Date | null;
  updatedAt: Date;
}

export interface OpenVersion {
  id: string;
  version: number;
  source: KbVersionSource;
  actorId: string;
  actorClient: string | null;
  missionRef: string | null;
  /** Milliseconds since the last save, measured by the database clock. */
  idleMs: number;
}

export interface VersionRow {
  id: string;
  tenantId: string;
  pageId: string;
  version: number;
  title: string;
  contentMd: string;
  source: KbVersionSource;
  actorId: string;
  actorClient: string | null;
  missionRef: string | null;
  startedAt: Date;
  lastSaveAt: Date;
  closedAt: Date | null;
  restoredFrom: number | null;
  redactedAt: Date | null;
}

export type VersionSummaryRow = Omit<VersionRow, "contentMd" | "tenantId" | "pageId">;

export interface NewVersion {
  tenantId: string;
  pageId: string;
  version: number;
  title: string;
  contentMd: string;
  source: KbVersionSource;
  actorId: string;
  actorClient: string | null;
  missionRef: string | null;
  /** Inserted already closed (restore, migration). */
  closed: boolean;
  restoredFrom: number | null;
}

export interface ImportedVersion {
  tenantId: string;
  pageId: string;
  version: number;
  title: string;
  contentMd: string;
  actorId: string;
  startedAt: Date;
  lastSaveAt: Date;
  closedAt: Date;
}

export interface IdleSession {
  id: string;
  tenantId: string;
  pageId: string;
}

interface VersionDbRow {
  id: string;
  tenant_id: string;
  page_id: string;
  version: number;
  title: string;
  content_md: string;
  source: KbVersionSource;
  actor_id: string;
  actor_client: string | null;
  mission_ref: string | null;
  started_at: Date;
  last_save_at: Date;
  closed_at: Date | null;
  restored_from: number | null;
  redacted_at: Date | null;
}

const codePoints = (s: string): number => Array.from(s).length;

function toVersionRow(r: VersionDbRow): VersionRow {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    pageId: r.page_id,
    version: r.version,
    title: r.title,
    contentMd: r.content_md,
    source: r.source,
    actorId: r.actor_id,
    actorClient: r.actor_client,
    missionRef: r.mission_ref,
    startedAt: r.started_at,
    lastSaveAt: r.last_save_at,
    closedAt: r.closed_at,
    restoredFrom: r.restored_from,
    redactedAt: r.redacted_at,
  };
}

export interface RedactionResult {
  /** Ids (never content) of the rows changed by this call, once each. */
  ids: string[];
  /** `false` when closed rows still contain the needle after the bounded passes (the caller must report it). */
  complete: boolean;
}

/**
 * Data access of the version rows (raw SQL, every query tenant scoped, every value bound).
 * LOCK ORDER of every writer here (and of the pages module): page row, then version rows; the
 * space-tree advisory lock is NOT taken (a save does not change the tree). The page lock is
 * `FOR NO KEY UPDATE` (a save changes no key column, so it never blocks the FOR KEY SHARE that child
 * rows of other writers take); the sweeper takes it with SKIP LOCKED and picks skipped pages on its
 * next tick. Timestamps of the session come from the database clock (`NOW_UTC`), once per statement.
 */
@Injectable()
export class KbVersionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  get client(): KbPagesDb {
    return this.prisma;
  }

  async lockPage(tx: KbPagesDb, tenantId: string, pageId: string): Promise<LockedPage | null> {
    const rows = await tx.$queryRaw<
      Array<{ id: string; space_id: string; title: string; content_md: string; version: number; revision: number; deleted_at: Date | null; updated_at: Date }>
    >(Prisma.sql`
      SELECT id, space_id, title, content_md, version, revision, deleted_at, updated_at
        FROM kb_pages WHERE tenant_id = ${tenantId} AND id = ${pageId} FOR NO KEY UPDATE`);
    const r = rows[0];
    return r
      ? { id: r.id, spaceId: r.space_id, title: r.title, contentMd: r.content_md, version: r.version, revision: r.revision, deletedAt: r.deleted_at, updatedAt: r.updated_at }
      : null;
  }

  async findOpenVersion(tx: KbPagesDb, tenantId: string, pageId: string): Promise<OpenVersion | null> {
    const rows = await tx.$queryRaw<
      Array<{ id: string; version: number; source: KbVersionSource; actor_id: string; actor_client: string | null; mission_ref: string | null; idle_ms: number }>
    >(Prisma.sql`
      SELECT id, version, source::text AS source, actor_id, actor_client, mission_ref,
             (EXTRACT(EPOCH FROM (${NOW_UTC} - last_save_at)) * 1000)::float8 AS idle_ms
        FROM kb_page_versions
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND closed_at IS NULL
       FOR UPDATE`);
    const r = rows[0];
    return r
      ? { id: r.id, version: r.version, source: r.source, actorId: r.actor_id, actorClient: r.actor_client, missionRef: r.mission_ref, idleMs: Number(r.idle_ms) }
      : null;
  }

  /**
   * Lock-free pre-check of the owner close: is there an OPEN row of this actor on this channel?
   * Plain SELECT (no FOR UPDATE, no page lock, no content column). `false` linearizes before any
   * concurrent open; `true` is re-checked under the page lock by the caller.
   */
  async hasOwnOpenVersion(
    db: KbPagesDb,
    args: { tenantId: string; pageId: string; actorId: string; source: KbVersionSource },
  ): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_page_versions
       WHERE tenant_id = ${args.tenantId} AND page_id = ${args.pageId} AND closed_at IS NULL
         AND actor_id = ${args.actorId} AND source = ${args.source}::"KbSource"
       LIMIT 1`);
    return rows.length > 0;
  }

  async updateOpenVersion(tx: KbPagesDb, id: string, title: string, contentMd: string): Promise<void> {
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE kb_page_versions
         SET title = ${title}, content_md = ${contentMd},
             last_save_at = GREATEST(last_save_at, ${NOW_UTC})
       WHERE id = ${id} AND closed_at IS NULL`);
    if (n !== 1) throw new Error("kb version row is not open");
  }

  /** Closes an open row at its last save (never later than now). Idempotent: a closed row is untouched. */
  async closeVersion(tx: KbPagesDb, id: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      UPDATE kb_page_versions SET closed_at = LEAST(last_save_at, ${NOW_UTC})
       WHERE id = ${id} AND closed_at IS NULL`);
  }

  async insertVersion(tx: KbPagesDb, v: NewVersion): Promise<void> {
    // ONE timestamp for started_at, last_save_at and closed_at (the CHECK compares them at ms precision).
    const closedAt = v.closed ? Prisma.sql`(SELECT ts FROM t)` : Prisma.sql`NULL`;
    await tx.$executeRaw(Prisma.sql`
      WITH t AS (SELECT ${NOW_UTC} AS ts)
      INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id,
                                    actor_client, mission_ref, started_at, last_save_at, closed_at, restored_from)
      VALUES (${randomUUID()}, ${v.tenantId}, ${v.pageId}, ${v.version}, ${v.title}, ${v.contentMd},
              ${v.source}::"KbSource", ${v.actorId}, ${v.actorClient}, ${v.missionRef},
              (SELECT ts FROM t), (SELECT ts FROM t), ${closedAt}, ${v.restoredFrom})`);
  }

  /** Page row in lockstep with the latest version row; `version` is always the latest number. */
  async updatePage(
    tx: KbPagesDb,
    a: { tenantId: string; pageId: string; title: string; contentMd: string; version: number; actorId: string },
  ): Promise<{ version: number; revision: number; updatedAt: Date }> {
    const rows = await tx.$queryRaw<Array<{ version: number; revision: number; updated_at: Date }>>(Prisma.sql`
      UPDATE kb_pages
         SET title = ${a.title}, content_md = ${a.contentMd}, version = ${a.version},
             revision = revision + 1, updated_by = ${a.actorId}, updated_at = ${NOW_UTC}
       WHERE tenant_id = ${a.tenantId} AND id = ${a.pageId}
       RETURNING version, revision, updated_at`);
    const r = rows[0];
    if (!r) throw new Error("kb page row vanished under its lock");
    return { version: r.version, revision: r.revision, updatedAt: r.updated_at };
  }

  async insertRevision(
    tx: KbPagesDb,
    row: { tenantId: string; pageId: string; revision: number; contentSha256: string },
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO kb_page_revisions (page_id, revision, tenant_id, content_sha256)
      VALUES (${row.pageId}, ${row.revision}, ${row.tenantId}, ${row.contentSha256})`);
  }

  /** The logged content hash of one revision of the page (tenant scoped), `null` when unknown or pruned. */
  async findRevisionSha(db: KbPagesDb, tenantId: string, pageId: string, revision: number): Promise<string | null> {
    const rows = await db.$queryRaw<Array<{ content_sha256: string }>>(Prisma.sql`
      SELECT content_sha256 FROM kb_page_revisions
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND revision = ${revision}`);
    return rows[0]?.content_sha256 ?? null;
  }

  /** Keeps the `keep` highest revisions of the page (the revision log holds the last 50). */
  async pruneRevisions(tx: KbPagesDb, pageId: string, keep: number): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM kb_page_revisions
       WHERE page_id = ${pageId}
         AND revision <= (SELECT max(revision) FROM kb_page_revisions WHERE page_id = ${pageId}) - ${keep}`);
  }

  async findVersionRow(db: KbPagesDb, tenantId: string, pageId: string, version: number): Promise<VersionRow | null> {
    const rows = await db.$queryRaw<VersionDbRow[]>(Prisma.sql`
      SELECT id, tenant_id, page_id, version, title, content_md, source::text AS source, actor_id, actor_client,
             mission_ref, started_at, last_save_at, closed_at, restored_from, redacted_at
        FROM kb_page_versions
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND version = ${version}`);
    return rows[0] ? toVersionRow(rows[0]) : null;
  }

  async versionExists(db: KbPagesDb, pageId: string, version: number): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_page_versions WHERE page_id = ${pageId} AND version = ${version}`);
    return rows.length > 0;
  }

  /** Newest first, without content; `before` is exclusive (cursor). */
  async listVersions(
    db: KbPagesDb,
    args: { tenantId: string; pageId: string; before: number | null; limit: number },
  ): Promise<VersionSummaryRow[]> {
    const rows = await db.$queryRaw<VersionDbRow[]>(Prisma.sql`
      SELECT id, version, title, source::text AS source, actor_id, actor_client, mission_ref, started_at,
             last_save_at, closed_at, restored_from, redacted_at
        FROM kb_page_versions
       WHERE tenant_id = ${args.tenantId} AND page_id = ${args.pageId}
         ${args.before === null ? Prisma.empty : Prisma.sql`AND version < ${args.before}`}
       ORDER BY version DESC
       LIMIT ${args.limit}`);
    return rows.map((r) => ({
      id: r.id,
      version: r.version,
      title: r.title,
      source: r.source,
      actorId: r.actor_id,
      actorClient: r.actor_client,
      missionRef: r.mission_ref,
      startedAt: r.started_at,
      lastSaveAt: r.last_save_at,
      closedAt: r.closed_at,
      restoredFrom: r.restored_from,
      redactedAt: r.redacted_at,
    }));
  }

  /** True when every timestamp is not later than the database clock. */
  async timestampsInPast(db: KbPagesDb, dates: Date[]): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ ok: boolean }>>(Prisma.sql`
      SELECT bool_and(t <= clock_timestamp()) AS ok
        FROM unnest(${dates.map((d) => d.toISOString())}::timestamptz[]) AS t`);
    return rows[0]?.ok === true;
  }

  /** Historical row of the legacy migration: closed, with its supplied timestamps (validated by the service). */
  async insertImportedVersion(tx: KbPagesDb, v: ImportedVersion): Promise<void> {
    const at = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id,
                                    actor_client, mission_ref, started_at, last_save_at, closed_at)
      VALUES (${randomUUID()}, ${v.tenantId}, ${v.pageId}, ${v.version}, ${v.title}, ${v.contentMd},
              'migration'::"KbSource", ${v.actorId}, NULL, NULL, ${at(v.startedAt)}, ${at(v.lastSaveAt)}, ${at(v.closedAt)})`);
  }

  // ---------------------------------------------------------------------------------------------
  // sweeper
  // ---------------------------------------------------------------------------------------------

  private nowOrFixed(now: Date | undefined): Prisma.Sql {
    return now ? Prisma.sql`(${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : NOW_UTC;
  }

  /** Open rows idle for more than `idleMs` (from last_save_at), oldest first, bounded. */
  async listIdleSessions(tx: KbPagesDb, args: { idleMs: number; limit: number; now?: Date }): Promise<IdleSession[]> {
    const now = this.nowOrFixed(args.now);
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; page_id: string }>>(Prisma.sql`
      SELECT id, tenant_id, page_id FROM kb_page_versions
       WHERE closed_at IS NULL AND last_save_at < ${now} - make_interval(secs => ${args.idleMs / 1000}::float8)
       ORDER BY last_save_at, id
       LIMIT ${args.limit}`);
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, pageId: r.page_id }));
  }

  /**
   * Takes the page lock a save takes, WITHOUT waiting (SKIP LOCKED): false when the page is gone or
   * a writer holds it right now (the session is then picked on the next tick).
   */
  async lockPageRow(tx: KbPagesDb, tenantId: string, pageId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM kb_pages WHERE tenant_id = ${tenantId} AND id = ${pageId}
       FOR NO KEY UPDATE SKIP LOCKED`);
    return rows.length > 0;
  }

  /** Closes the row only if it is still open and still idle (a save may have won the page lock). */
  async closeIdleSession(tx: KbPagesDb, args: { id: string; idleMs: number; now?: Date }): Promise<boolean> {
    const now = this.nowOrFixed(args.now);
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE kb_page_versions SET closed_at = LEAST(last_save_at, ${now})
       WHERE id = ${args.id} AND closed_at IS NULL
         AND last_save_at < ${now} - make_interval(secs => ${args.idleMs / 1000}::float8)`);
    return n === 1;
  }

  // ---------------------------------------------------------------------------------------------
  // redaction primitive (ALY-42.20 owns the route and the page-level behaviour)
  // ---------------------------------------------------------------------------------------------

  /**
   * Replaces `needle` by `replacement` in the title and content of the CLOSED rows of one page that
   * contain it, stamping each with a NEW `redacted_at` (database clock, UTC, strictly newer than the
   * row's previous one; the trigger bounds it to now + 1 minute). Literal match only (`position`,
   * `replace`, never LIKE). Works in batches under row locks, repeats while a row still contains the
   * needle (a replace can recompose it), and reports `complete: false` when matches remain after the
   * bounded passes. Returns ids only, never content. The caller holds the page lock and deletes the
   * page's older revision log.
   */
  async redactVersionRows(
    tx: KbPagesDb,
    args: { tenantId: string; pageId: string; needle: string; replacement: string; batchSize?: number },
  ): Promise<RedactionResult> {
    const { tenantId, pageId, needle, replacement } = args;
    if (codePoints(needle) < MIN_NEEDLE_CODE_POINTS) throw new RangeError("redaction needle is too short");
    if (replacement.length === 0) throw new RangeError("redaction placeholder is empty");
    if (codePoints(replacement) > MAX_PLACEHOLDER_CODE_POINTS) throw new RangeError("redaction placeholder is too long");
    if (replacement.includes(needle) || needle.includes("\u0000") || replacement.includes("\u0000")) {
      throw new RangeError("redaction text is not storable or would not remove the needle");
    }
    const batch = Math.min(Math.max(args.batchSize ?? REDACTION_BATCH, 1), 500);
    const changed = new Set<string>();
    for (let pass = 0; pass < REDACTION_MAX_PASSES; pass += 1) {
      let changedInPass = 0;
      for (let i = 0; i < REDACTION_MAX_BATCHES; i += 1) {
        const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          WITH picked AS (
            SELECT id FROM kb_page_versions
             WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND closed_at IS NOT NULL
               AND (position(${needle}::text in content_md) > 0 OR position(${needle}::text in title) > 0)
               AND char_length(replace(content_md, ${needle}::text, ${replacement}::text)) <= char_length(content_md) * 2.5 + 64
               AND char_length(replace(title, ${needle}::text, ${replacement}::text)) <= char_length(title) * 2.5 + 64
             ORDER BY version
             LIMIT ${batch}
             FOR UPDATE
          )
          UPDATE kb_page_versions v
             SET title = replace(v.title, ${needle}::text, ${replacement}::text),
                 content_md = replace(v.content_md, ${needle}::text, ${replacement}::text),
                 redacted_at = GREATEST(${NOW_UTC}, COALESCE(v.redacted_at, '-infinity'::timestamp) + interval '1 millisecond')
            FROM picked
           WHERE v.id = picked.id
          RETURNING v.id`);
        for (const r of rows) changed.add(r.id);
        changedInPass += rows.length;
        if (rows.length < batch) break;
      }
      if (changedInPass === 0) break;
    }
    const remaining = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_page_versions
       WHERE tenant_id = ${tenantId} AND page_id = ${pageId} AND closed_at IS NOT NULL
         AND (position(${needle}::text in content_md) > 0 OR position(${needle}::text in title) > 0)
       LIMIT 1`);
    return { ids: [...changed], complete: remaining.length === 0 };
  }
}
