import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { KbPrincipal, KbSpaceKindValue } from "../policy/kb-policy.types.js";
import { readableSpacesWhere } from "../policy/readable-space-ids.js";
import type { KbSpaceRecord } from "../spaces/kb-spaces.repository.js";
import { ensureCompanySpace, ensurePersonalSpace } from "../spaces/kb-space-provisioning.js";
import { KB_LIMITS } from "../limits/kb-limits.js";
import { KB_COMPANY_SPACE_KEY } from "../spaces/kb-spaces.service.js";
import { NOW_UTC } from "../versions/kb-time.js";

/** Anything that runs raw SQL: PrismaService or a transaction client. */
export type KbPagesDb = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

export interface KbPageRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  parentId: string | null;
  position: string;
  shortId: string;
  title: string;
  /** `null` when the lookup did not ask for the content. */
  contentMd: string | null;
  version: number;
  revision: number;
  deletedAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedBy: string;
  updatedAt: Date;
}

export interface KbPageWithSpace {
  page: KbPageRecord;
  space: KbSpaceRecord;
  /**
   * Only when the lookup asked for it (`copiedFromReadableBy`): the source page of the latest
   * `copied_from` event, or `null` when the page is not a copy or that reader cannot read the live
   * source (ALY-54 AC-06). Absent when not asked.
   */
  copiedFrom?: KbCopiedFromRecord | null;
}

/** What the read route needs to address the source of a copy (title and space for its `url_path`). */
export interface KbCopiedFromRecord {
  shortId: string;
  title: string;
  spaceKind: KbSpaceKindValue;
  projectKey: string | null;
}

export interface KbTreeRow {
  id: string;
  shortId: string;
  parentId: string | null;
  title: string;
  position: string;
  version: number;
  revision: number;
  updatedAt: Date;
  hasChildren: boolean;
}

export interface KbNewPage {
  id: string;
  tenantId: string;
  spaceId: string;
  parentId: string | null;
  position: string;
  shortId: string;
  title: string;
  contentMd: string;
  actorId: string;
}

/** A page row locked for a move, with the content the save-hook event carries. */
export interface LockedMovePage {
  id: string;
  spaceId: string;
  parentId: string | null;
  position: string;
  title: string;
  contentMd: string;
  version: number;
  revision: number;
  deletedAt: Date | null;
  updatedAt: Date;
}

export interface KbNewVersion {
  id: string;
  tenantId: string;
  pageId: string;
  title: string;
  contentMd: string;
  source: "human" | "agent" | "migration";
  actorId: string;
  actorClient: string | null;
  missionRef: string | null;
  /** The migration source stores version 1 already closed (no open session). */
  closed: boolean;
}

interface PageJoinRow {
  id: string;
  tenant_id: string;
  space_id: string;
  parent_id: string | null;
  position: string;
  short_id: string;
  title: string;
  content_md: string | null;
  version: number;
  revision: number;
  deleted_at: Date | null;
  created_by: string;
  created_at: Date;
  updated_by: string;
  updated_at: Date;
  space_kind: KbSpaceKindValue;
  space_project_id: string | null;
  space_owner_user_id: string | null;
  space_orphaned_at: Date | null;
  space_deleted_at: Date | null;
  project_key: string | null;
  project_name: string | null;
  project_team_id: string | null;
  project_status: string | null;
  project_deleted: boolean;
  team_deleted: boolean;
  /** Selected only when the lookup asks for the copy source (`copiedFromReadableBy`). */
  copied_from_short_id?: string | null;
  copied_from_title?: string | null;
  copied_from_space_kind?: KbSpaceKindValue | null;
  copied_from_project_key?: string | null;
}

interface SpaceRow {
  id: string;
  kind: KbSpaceKindValue;
  tenant_id: string;
  project_id: string | null;
  owner_user_id: string | null;
  orphaned_at: Date | null;
  deleted_at: Date | null;
  project_key: string | null;
  project_name: string | null;
  project_team_id: string | null;
  project_status: string | null;
  project_deleted: boolean;
  team_deleted: boolean;
}

const SPACE_FROM = Prisma.sql`
    FROM kb_spaces s
    LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
    LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id`;

const SPACE_COLUMNS = Prisma.sql`
  s.id, s.kind::text AS kind, s.tenant_id, s.project_id, s.owner_user_id, s.orphaned_at, s.deleted_at,
  p.key AS project_key, p.name AS project_name, p.team_id AS project_team_id, p.status::text AS project_status,
  (s.kind = 'project' AND (p.id IS NULL OR p.deleted_at IS NOT NULL)) AS project_deleted,
  (s.kind = 'project' AND (t.id IS NULL OR t.deleted_at IS NOT NULL)) AS team_deleted`;

function toSpaceRecord(row: SpaceRow): KbSpaceRecord {
  return {
    id: row.id,
    projectKey: row.project_key,
    projectName: row.project_name,
    descriptor: {
      kind: row.kind,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      projectTeamId: row.project_team_id,
      projectArchived: row.project_status === "archived",
      projectDeleted: row.project_deleted,
      teamDeleted: row.team_deleted,
      ownerUserId: row.owner_user_id,
      orphanedAt: row.orphaned_at,
      deletedAt: row.deleted_at,
    },
  };
}

function toPageRecord(row: PageJoinRow): KbPageRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    spaceId: row.space_id,
    parentId: row.parent_id,
    position: row.position,
    shortId: row.short_id,
    title: row.title,
    contentMd: row.content_md,
    version: row.version,
    revision: row.revision,
    deletedAt: row.deleted_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function toCopiedFrom(row: PageJoinRow): KbCopiedFromRecord | null {
  if (!row.copied_from_short_id || row.copied_from_title == null || !row.copied_from_space_kind) return null;
  return {
    shortId: row.copied_from_short_id,
    title: row.copied_from_title,
    spaceKind: row.copied_from_space_kind,
    projectKey: row.copied_from_project_key ?? null,
  };
}

/** Leaves one page out of a sibling query (no clause when there is none). */
function excludeClause(excludeId: string | undefined): Prisma.Sql {
  return excludeId === undefined ? Prisma.sql`TRUE` : Prisma.sql`id <> ${excludeId}`;
}

/** The parent filter of a sibling set: the space root has a NULL parent. */
function parentFilter(parentId: string | null): Prisma.Sql {
  return parentId === null ? Prisma.sql`parent_id IS NULL` : Prisma.sql`parent_id = ${parentId}`;
}

/**
 * Data access of the kb pages (raw SQL only, every query tenant scoped, every value a bound
 * parameter). No business rule lives here: the service decides, this class answers and writes.
 *
 * Write contract (db/migrations/202610111900_kb_core/README.md): the caller takes the space-tree
 * advisory lock FIRST (`lockSpaceTree`), then reads and writes pages; inserts use a bare
 * `ON CONFLICT DO NOTHING` (never a spelled-out target, so a `db push` database without the partial
 * indexes still works); `kb.purge` is never set here.
 */
@Injectable()
export class KbPagesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The non-transactional client for reads outside a write transaction. */
  get client(): KbPagesDb {
    return this.prisma;
  }

  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, options?: { timeout?: number }): Promise<T> {
    return this.prisma.$transaction(fn, { timeout: options?.timeout ?? 15_000, maxWait: 5_000 });
  }

  /**
   * ONE lookup of a page by UUID or by short id (exact, case-sensitive match on the unique index),
   * joined with its space and project facts, inside the tenant. The content is read only when asked.
   *
   * `copiedFromReadableBy` (the page read routes, ALY-54 AC-06): the same statement also reads the
   * source of the page's LATEST `copied_from` event (`page_id` = the copy, `related_page_id` = the
   * source; the table has no FK), kept only when that source is live and its space is readable by this
   * reader (`readableSpacesWhere`, the rule of every read). Otherwise `copiedFrom` is `null`. The
   * source id is never selected.
   */
  async findPage(
    tenantId: string,
    by: { id: string } | { shortId: string },
    options: { includeContent?: boolean; copiedFromReadableBy?: KbPrincipal } = {},
  ): Promise<KbPageWithSpace | null> {
    const key = "id" in by ? Prisma.sql`pg.id = ${by.id}` : Prisma.sql`pg.short_id = ${by.shortId}`;
    const content = options.includeContent ? Prisma.sql`pg.content_md` : Prisma.sql`NULL::text AS content_md`;
    const reader = options.copiedFromReadableBy;
    const copiedColumns = reader
      ? Prisma.sql`, cf.short_id AS copied_from_short_id, cf.title AS copied_from_title,
             cf.space_kind AS copied_from_space_kind, cf.project_key AS copied_from_project_key`
      : Prisma.empty;
    // Inside the lateral, s/p/t are the SOURCE's space, project and team (the aliases of readableSpacesWhere).
    const copiedJoin = reader
      ? Prisma.sql`
        LEFT JOIN LATERAL (
          SELECT src.short_id, src.title, s.kind::text AS space_kind, p.key AS project_key
            FROM kb_pages src
            JOIN kb_spaces s ON s.id = src.space_id AND s.tenant_id = src.tenant_id
            LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
            LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
           WHERE src.tenant_id = pg.tenant_id
             AND src.id = (
                   SELECT e.related_page_id
                     FROM kb_page_events e
                    WHERE e.tenant_id = pg.tenant_id AND e.page_id = pg.id AND e.type = 'copied_from'
                    ORDER BY e.at DESC, e.id DESC
                    LIMIT 1)
             AND src.deleted_at IS NULL
             AND ${readableSpacesWhere(reader)}
        ) cf ON TRUE`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<PageJoinRow[]>(Prisma.sql`
      SELECT pg.id, pg.tenant_id, pg.space_id, pg.parent_id, pg.position, pg.short_id, pg.title, ${content},
             pg.version, pg.revision, pg.deleted_at, pg.created_by, pg.created_at, pg.updated_by, pg.updated_at,
             s.kind::text AS space_kind, s.project_id AS space_project_id, s.owner_user_id AS space_owner_user_id,
             s.orphaned_at AS space_orphaned_at, s.deleted_at AS space_deleted_at,
             p.key AS project_key, p.name AS project_name, p.team_id AS project_team_id,
             p.status::text AS project_status,
             (s.kind = 'project' AND (p.id IS NULL OR p.deleted_at IS NOT NULL)) AS project_deleted,
             (s.kind = 'project' AND (t.id IS NULL OR t.deleted_at IS NOT NULL)) AS team_deleted
             ${copiedColumns}
        FROM kb_pages pg
        JOIN kb_spaces s ON s.id = pg.space_id AND s.tenant_id = pg.tenant_id
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
        ${copiedJoin}
       WHERE pg.tenant_id = ${tenantId} AND ${key}
       LIMIT 1`);
    const row = rows[0];
    if (!row) return null;
    const space = toSpaceRecord({
      id: row.space_id,
      kind: row.space_kind,
      tenant_id: row.tenant_id,
      project_id: row.space_project_id,
      owner_user_id: row.space_owner_user_id,
      orphaned_at: row.space_orphaned_at,
      deleted_at: row.space_deleted_at,
      project_key: row.project_key,
      project_name: row.project_name,
      project_team_id: row.project_team_id,
      project_status: row.project_status,
      project_deleted: row.project_deleted,
      team_deleted: row.team_deleted,
    });
    const found: KbPageWithSpace = { page: toPageRecord(row), space };
    if (reader) found.copiedFrom = toCopiedFrom(row);
    return found;
  }

  async findSpaceById(db: KbPagesDb, tenantId: string, spaceId: string): Promise<KbSpaceRecord | null> {
    const rows = await db.$queryRaw<SpaceRow[]>(Prisma.sql`
      SELECT ${SPACE_COLUMNS} ${SPACE_FROM}
       WHERE s.tenant_id = ${tenantId} AND s.id = ${spaceId}`);
    return rows[0] ? toSpaceRecord(rows[0]) : null;
  }

  /** `_company` or a project key; exact match, tenant scoped, oldest row wins like the ensure* readers. */
  async findSpaceByKey(tenantId: string, key: string): Promise<KbSpaceRecord | null> {
    const match =
      key === KB_COMPANY_SPACE_KEY ? Prisma.sql`s.kind = 'company'` : Prisma.sql`s.kind = 'project' AND p.key = ${key}`;
    const rows = await this.prisma.$queryRaw<SpaceRow[]>(Prisma.sql`
      SELECT ${SPACE_COLUMNS} ${SPACE_FROM}
       WHERE s.tenant_id = ${tenantId} AND ${match}
       ORDER BY s.created_at, s.id LIMIT 1`);
    return rows[0] ? toSpaceRecord(rows[0]) : null;
  }

  /** The caller's own personal space ROW, orphaned or not (the policy decides); null when truly absent. */
  async findPersonalSpace(tenantId: string, ownerUserId: string): Promise<KbSpaceRecord | null> {
    const rows = await this.prisma.$queryRaw<SpaceRow[]>(Prisma.sql`
      SELECT ${SPACE_COLUMNS} ${SPACE_FROM}
       WHERE s.tenant_id = ${tenantId} AND s.kind = 'personal' AND s.owner_user_id = ${ownerUserId}
       ORDER BY s.created_at, s.id LIMIT 1`);
    return rows[0] ? toSpaceRecord(rows[0]) : null;
  }

  /** Idempotent ensure of the tenant's company space, on the caller's transaction (write path of `_company`). */
  async ensureCompany(db: KbPagesDb, tenantId: string): Promise<string | null> {
    return (await ensureCompanySpace(db, tenantId))?.id ?? null;
  }

  /** Idempotent ensure of a member's personal space; null when it is orphaned (never reopened) or the tenant is gone. */
  async ensurePersonal(db: KbPagesDb, tenantId: string, ownerUserId: string): Promise<string | null> {
    const ref = await ensurePersonalSpace(db, { tenantId, ownerUserId });
    return ref && !ref.orphanedAt ? ref.id : null;
  }

  /**
   * First statement of a write transaction: a bounded wait for every lock the transaction takes
   * afterwards (the ensure inserts waiting on a unique index included, then the space-tree lock). A
   * blocked caller fails with SQLSTATE 55P03 (answered 429) instead of holding a pooled connection
   * for the whole transaction timeout. `set_config(..., true)` is the transaction-local SET LOCAL.
   */
  async setLockTimeout(tx: KbPagesDb): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${KB_LIMITS.lockTimeout}, true)`);
  }

  /** Space-tree lock (README Contracts): transaction advisory lock BEFORE any page write. */
  async lockSpaceTree(tx: KbPagesDb, spaceId: string): Promise<void> {
    // $executeRaw: the function returns void, which $queryRaw cannot deserialize.
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${spaceId}, 0))`);
  }

  async countLivePages(tx: KbPagesDb, tenantId: string, spaceId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND deleted_at IS NULL`);
    return rows[0]?.n ?? 0;
  }

  /**
   * Live AND trashed rows of a space: the total-rows backstop of the create path (ALY-42.14). Trashed
   * rows stay until the purge, so create-delete cycles would otherwise grow the table without ever
   * touching the live cap. Same predicate prefix as `countLivePages` (one indexed range of the space).
   */
  async countAllPages(tx: KbPagesDb, tenantId: string, spaceId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId}`);
    return rows[0]?.n ?? 0;
  }

  async countLiveChildren(tx: KbPagesDb, tenantId: string, spaceId: string, parentId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND parent_id = ${parentId} AND deleted_at IS NULL`);
    return rows[0]?.n ?? 0;
  }

  /**
   * Depth of a page (a root page is 1): length of its ancestor chain, walked with a recursive CTE
   * bounded at 64 steps, so a corrupted cycle terminates. Null when the page does not exist.
   */
  async depthOf(tx: KbPagesDb, tenantId: string, pageId: string): Promise<number | null> {
    const rows = await tx.$queryRaw<Array<{ depth: number | null }>>(Prisma.sql`
      WITH RECURSIVE chain(id, parent_id, depth) AS (
        SELECT id, parent_id, 1 FROM kb_pages WHERE tenant_id = ${tenantId} AND id = ${pageId}
        UNION ALL
        SELECT p.id, p.parent_id, c.depth + 1
          FROM kb_pages p JOIN chain c ON p.id = c.parent_id
         WHERE p.tenant_id = ${tenantId} AND c.depth < ${KB_LIMITS.ancestorWalk}
      )
      SELECT max(depth)::int AS depth FROM chain`);
    return rows[0]?.depth ?? null;
  }

  /** A page of the tenant as seen under the lock (existence, space, trash state, position). */
  async findPageRow(
    tx: KbPagesDb,
    tenantId: string,
    pageId: string,
  ): Promise<{ id: string; spaceId: string; parentId: string | null; position: string; deletedAt: Date | null } | null> {
    const rows = await tx.$queryRaw<
      Array<{ id: string; space_id: string; parent_id: string | null; position: string; deleted_at: Date | null }>
    >(Prisma.sql`
      SELECT id, space_id, parent_id, position, deleted_at FROM kb_pages
       WHERE tenant_id = ${tenantId} AND id = ${pageId}`);
    const row = rows[0];
    return row
      ? { id: row.id, spaceId: row.space_id, parentId: row.parent_id, position: row.position, deletedAt: row.deleted_at }
      : null;
  }

  /**
   * Greatest live sibling position under the parent (`null` parent: the space root). `excludeId`
   * leaves one page out (the page being moved, which must not be its own neighbour).
   */
  async lastPosition(
    tx: KbPagesDb,
    tenantId: string,
    spaceId: string,
    parentId: string | null,
    excludeId?: string,
  ): Promise<string | null> {
    const rows = await tx.$queryRaw<Array<{ position: string }>>(Prisma.sql`
      SELECT position FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND ${parentFilter(parentId)} AND deleted_at IS NULL
         AND ${excludeClause(excludeId)}
       ORDER BY position COLLATE "C" DESC, id DESC LIMIT 1`);
    return rows[0]?.position ?? null;
  }

  /** Nearest live sibling position strictly above (`after`) or below (`before`) a position. */
  async neighborPosition(
    tx: KbPagesDb,
    tenantId: string,
    spaceId: string,
    parentId: string | null,
    position: string,
    direction: "above" | "below",
    excludeId?: string,
  ): Promise<string | null> {
    const compare =
      direction === "above"
        ? Prisma.sql`position COLLATE "C" > ${position}::text`
        : Prisma.sql`position COLLATE "C" < ${position}::text`;
    const order = direction === "above" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const rows = await tx.$queryRaw<Array<{ position: string }>>(Prisma.sql`
      SELECT position FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND ${parentFilter(parentId)}
         AND deleted_at IS NULL AND ${compare} AND ${excludeClause(excludeId)}
       ORDER BY position COLLATE "C" ${order} LIMIT 1`);
    return rows[0]?.position ?? null;
  }

  /**
   * Inserts the page (version 1, revision 1). `ON CONFLICT DO NOTHING` swallows any unique violation
   * without aborting the transaction; zero rows is then told apart: the short id is held by another
   * row (including a trashed page: the unique index covers every row) returns null so the caller
   * retries with a new value, anything else (a position collision under the lock, a duplicate id) is
   * thrown for the transaction retry.
   */
  async insertPage(tx: KbPagesDb, page: KbNewPage): Promise<{ createdAt: Date; updatedAt: Date } | null> {
    const rows = await tx.$queryRaw<Array<{ created_at: Date; updated_at: Date }>>(Prisma.sql`
      INSERT INTO kb_pages (id, tenant_id, space_id, parent_id, position, short_id, title, content_md,
                            version, revision, created_by, updated_by)
      VALUES (${page.id}, ${page.tenantId}, ${page.spaceId}, ${page.parentId}, ${page.position}, ${page.shortId},
              ${page.title}, ${page.contentMd}, 1, 1, ${page.actorId}, ${page.actorId})
      ON CONFLICT DO NOTHING
      RETURNING created_at, updated_at`);
    const row = rows[0];
    if (row) return { createdAt: row.created_at, updatedAt: row.updated_at };
    const taken = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_pages WHERE short_id = ${page.shortId} LIMIT 1`);
    if (taken.length > 0) return null;
    throw new KbPageInsertConflict();
  }

  async insertVersion(tx: KbPagesDb, version: KbNewVersion): Promise<void> {
    // ONE UTC timestamp for started_at, last_save_at and closed_at (A4): never the session TimeZone.
    const closedAt = version.closed ? Prisma.sql`(SELECT ts FROM t)` : Prisma.sql`NULL`;
    await tx.$executeRaw(Prisma.sql`
      WITH t AS (SELECT ${NOW_UTC} AS ts)
      INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id,
                                    actor_client, mission_ref, started_at, last_save_at, closed_at)
      VALUES (${version.id}, ${version.tenantId}, ${version.pageId}, 1, ${version.title}, ${version.contentMd},
              ${version.source}::"KbSource", ${version.actorId}, ${version.actorClient}, ${version.missionRef},
              (SELECT ts FROM t), (SELECT ts FROM t), ${closedAt})`);
  }

  async insertRevision(
    tx: KbPagesDb,
    row: { tenantId: string; pageId: string; revision: number; contentSha256: string },
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO kb_page_revisions (page_id, revision, tenant_id, content_sha256)
      VALUES (${row.pageId}, ${row.revision}, ${row.tenantId}, ${row.contentSha256})`);
  }

  async insertEvent(
    tx: KbPagesDb,
    row: {
      id: string;
      tenantId: string;
      pageId: string;
      type: string;
      actorId: string;
      source: "human" | "agent" | "migration";
      toParentId: string | null;
      /** Set by moves only (the parent the page left). */
      fromParentId?: string | null;
      /** Set by `copied_from` only: the SOURCE page of the copy (`pageId` is the copy), ALY-42.21. */
      relatedPageId?: string | null;
      version: number;
    },
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO kb_page_events (id, tenant_id, page_id, type, actor_id, source, from_parent_id, to_parent_id,
                                  related_page_id, version, at)
      VALUES (${row.id}, ${row.tenantId}, ${row.pageId}, ${row.type}, ${row.actorId}, ${row.source}::"KbSource",
              ${row.fromParentId ?? null}, ${row.toParentId}, ${row.relatedPageId ?? null}, ${row.version}, ${NOW_UTC})`);
  }

  // ---------------------------------------------------------------------------------------------
  // personal Inbox (ALY-42.21)
  // ---------------------------------------------------------------------------------------------

  /** The Inbox page id of a personal space as seen under the space-tree lock (`null`: none yet). */
  async findInboxPageId(tx: KbPagesDb, tenantId: string, spaceId: string): Promise<string | null> {
    const rows = await tx.$queryRaw<Array<{ inbox_page_id: string | null }>>(Prisma.sql`
      SELECT inbox_page_id FROM kb_spaces
       WHERE tenant_id = ${tenantId} AND id = ${spaceId} AND kind = 'personal'`);
    return rows[0]?.inbox_page_id ?? null;
  }

  /**
   * Points the space at its (new) Inbox page, only when it still holds the id the caller read (a
   * compare-and-set under the space lock). Zero rows is a lost race and is retried by the transaction
   * retry. The database trigger checks that the page belongs to the same tenant and space.
   */
  async setInboxPageId(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; expected: string | null; pageId: string },
  ): Promise<void> {
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE kb_spaces SET inbox_page_id = ${args.pageId}
       WHERE tenant_id = ${args.tenantId} AND id = ${args.spaceId} AND kind = 'personal'
         AND inbox_page_id IS NOT DISTINCT FROM ${args.expected}::text`);
    if (n !== 1) throw new KbPageInsertConflict();
  }

  // ---------------------------------------------------------------------------------------------
  // move and reorder (ALY-42.8)
  // ---------------------------------------------------------------------------------------------

  /**
   * Second lock of a move (lock order: the space-tree lock FIRST, then this PAGE row): the page
   * row `FOR NO KEY UPDATE`, like a save, with the facts the move and its save-hook event need.
   */
  async lockPageForMove(tx: KbPagesDb, tenantId: string, pageId: string): Promise<LockedMovePage | null> {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        space_id: string;
        parent_id: string | null;
        position: string;
        title: string;
        content_md: string;
        version: number;
        revision: number;
        deleted_at: Date | null;
        updated_at: Date;
      }>
    >(Prisma.sql`
      SELECT id, space_id, parent_id, position, title, content_md, version, revision, deleted_at, updated_at
        FROM kb_pages WHERE tenant_id = ${tenantId} AND id = ${pageId} FOR NO KEY UPDATE`);
    const r = rows[0];
    return r
      ? {
          id: r.id,
          spaceId: r.space_id,
          parentId: r.parent_id,
          position: r.position,
          title: r.title,
          contentMd: r.content_md,
          version: r.version,
          revision: r.revision,
          deletedAt: r.deleted_at,
          updatedAt: r.updated_at,
        }
      : null;
  }

  /**
   * Walks the ancestor chain of `startId` (itself included) with a recursive CTE bounded at
   * `ancestorWalk` steps: its length (a root page is 1) and whether `lookForId` is on it. Null when
   * `startId` does not exist. Cycle and depth checks of a move read this under the tree lock.
   */
  async ancestry(
    tx: KbPagesDb,
    tenantId: string,
    startId: string,
    lookForId: string,
  ): Promise<{ depth: number; contains: boolean } | null> {
    const rows = await tx.$queryRaw<Array<{ depth: number | null; contains: boolean | null }>>(Prisma.sql`
      WITH RECURSIVE chain(id, parent_id, depth) AS (
        SELECT id, parent_id, 1 FROM kb_pages WHERE tenant_id = ${tenantId} AND id = ${startId}
        UNION ALL
        SELECT p.id, p.parent_id, c.depth + 1
          FROM kb_pages p JOIN chain c ON p.id = c.parent_id
         WHERE p.tenant_id = ${tenantId} AND c.depth < ${KB_LIMITS.ancestorWalk}
      )
      SELECT max(depth)::int AS depth, coalesce(bool_or(id = ${lookForId}), false) AS contains FROM chain`);
    const row = rows[0];
    if (!row || row.depth === null) return null;
    return { depth: row.depth, contains: row.contains === true };
  }

  /**
   * Levels of the live subtree rooted at `pageId`, the page itself included (a leaf is 1), walked
   * with a recursive CTE bounded at `ancestorWalk` levels.
   */
  async subtreeHeight(tx: KbPagesDb, tenantId: string, spaceId: string, pageId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ height: number | null }>>(Prisma.sql`
      WITH RECURSIVE subtree(id, lvl) AS (
        SELECT id, 1 FROM kb_pages WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND id = ${pageId}
        UNION ALL
        SELECT c.id, s.lvl + 1
          FROM kb_pages c JOIN subtree s ON c.parent_id = s.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId} AND c.deleted_at IS NULL
           AND s.lvl < ${KB_LIMITS.ancestorWalk}
      )
      SELECT max(lvl)::int AS height FROM subtree`);
    return rows[0]?.height ?? 1;
  }

  /** Live sibling ids under the parent in their current (bytewise) order. */
  async listSiblingIds(tx: KbPagesDb, tenantId: string, spaceId: string, parentId: string | null): Promise<string[]> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND ${parentFilter(parentId)} AND deleted_at IS NULL
       ORDER BY position COLLATE "C", id`);
    return rows.map((r) => r.id);
  }

  /**
   * Two-phase renumbering of live siblings: every row first takes its unique TEMPORARY value, then
   * its FINAL one. The partial unique indexes are not deferrable, so a single statement could hit a
   * transient duplicate; after phase 1 no row holds a real key. `updated_at` and every other column
   * are untouched (a rebalance is not an edit). The caller holds the space-tree lock and a bounded
   * `lock_timeout`; a row count that differs from the plan is thrown for the transaction retry.
   */
  async renumberSiblings(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; steps: ReadonlyArray<{ id: string; temporary: string; final: string }> },
  ): Promise<void> {
    const { tenantId, spaceId, steps } = args;
    if (steps.length === 0) return;
    const ids = steps.map((s) => s.id);
    for (const phase of ["temporary", "final"] as const) {
      const values = steps.map((s) => s[phase]);
      const n = await tx.$executeRaw(Prisma.sql`
        UPDATE kb_pages p SET position = v.pos
          FROM unnest(${ids}::text[], ${values}::text[]) AS v(id, pos)
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.id = v.id AND p.deleted_at IS NULL`);
      if (n !== steps.length) throw new KbPageInsertConflict();
    }
  }

  /**
   * The move itself: parent and position, nothing else (`updated_at`, `updated_by`, version and
   * revision stay: a move is a tree change, not an edit). The cycle and space triggers are the
   * database backstop of the checks done under the lock.
   */
  async setParentAndPosition(
    tx: KbPagesDb,
    args: { tenantId: string; pageId: string; parentId: string | null; position: string },
  ): Promise<boolean> {
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE kb_pages SET parent_id = ${args.parentId}, position = ${args.position}
       WHERE tenant_id = ${args.tenantId} AND id = ${args.pageId} AND deleted_at IS NULL`);
    return n === 1;
  }

  /**
   * Live pages of a space below `parentId` (the root when null) down to `depth` levels, in ONE
   * statement (recursive CTE over the (tenant, space, deleted) and parent indexes). No content column
   * is read. Order: level, parent, position (bytewise), id.
   */
  async listTree(
    db: KbPagesDb,
    args: { tenantId: string; spaceId: string; parentId: string | null; depth: number },
  ): Promise<KbTreeRow[]> {
    const { tenantId, spaceId, parentId, depth } = args;
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        short_id: string;
        parent_id: string | null;
        title: string;
        position: string;
        version: number;
        revision: number;
        updated_at: Date;
        has_children: boolean;
      }>
    >(Prisma.sql`
      WITH RECURSIVE tree AS (
        SELECT p.id, p.short_id, p.parent_id, p.title, p.position, p.version, p.revision, p.updated_at, 1 AS lvl
          FROM kb_pages p
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.deleted_at IS NULL
           AND ${parentId === null ? Prisma.sql`p.parent_id IS NULL` : Prisma.sql`p.parent_id = ${parentId}`}
        UNION ALL
        SELECT c.id, c.short_id, c.parent_id, c.title, c.position, c.version, c.revision, c.updated_at, t.lvl + 1
          FROM kb_pages c
          JOIN tree t ON c.parent_id = t.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId} AND c.deleted_at IS NULL AND t.lvl < ${depth}
      )
      SELECT t.id, t.short_id, t.parent_id, t.title, t.position, t.version, t.revision, t.updated_at,
             EXISTS (SELECT 1 FROM kb_pages k
                      WHERE k.parent_id = t.id AND k.tenant_id = ${tenantId} AND k.space_id = ${spaceId}
                        AND k.deleted_at IS NULL) AS has_children
        FROM tree t
       ORDER BY t.lvl, t.parent_id NULLS FIRST, t.position COLLATE "C", t.id`);
    return rows.map((r) => ({
      id: r.id,
      shortId: r.short_id,
      parentId: r.parent_id,
      title: r.title,
      position: r.position,
      version: r.version,
      revision: r.revision,
      updatedAt: r.updated_at,
      hasChildren: r.has_children,
    }));
  }
}

/** A zero-row insert that is not a short id collision (position or id collision); the transaction is retried. */
export class KbPageInsertConflict extends Error {
  constructor() {
    super("kb page insert conflict");
    this.name = "KbPageInsertConflict";
  }
}
