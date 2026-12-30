import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import type { KbSourceName } from "../kb.contract.js";
import type { KbPagesDb } from "../pages/kb-pages.repository.js";
import { NOW_UTC } from "../versions/kb-time.js";

/** A live page with the authorship of its latest version (never the content). */
export interface KbRecentPageRow {
  id: string;
  shortId: string;
  /** The LIVE title of the page (`kb_pages.title`), never a version's. */
  title: string;
  updatedAt: Date;
  actorId: string;
  source: KbSourceName;
  actorClient: string | null;
  missionRef: string | null;
}

export interface KbRecentActivity {
  /** Newest update first, at most `limit`. */
  items: KbRecentPageRow[];
  /** Live pages of the space updated within the last 24 hours whose latest version is an agent version. */
  agentUpdates24h: number;
}

/** Data access of `GET /api/kb/spaces/:space/activity` (ALY-158 BR-07, AC-16, NFR-01). */
@Injectable()
export class KbSpaceActivityRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The non-transactional client for reads outside a write transaction. */
  get client(): KbPagesDb {
    return this.prisma;
  }

  /**
   * ONE statement: the `limit` most recently updated live pages of the space (index
   * `kb_pages_tenant_id_space_id_deleted_at_idx`; a space holds at most `pagesPerSpace` pages, which
   * bounds the sort) with their latest version row through the unique `(page_id, version)` index
   * (`kb_pages.version` is always the latest number), and the agent count over the live pages updated
   * within the last 24 hours of the UTC database clock. The count is the driving row, so an empty
   * space still answers one row (count 0, page columns NULL). The ORDER BY is a constant; every value
   * is a bound parameter; no content column is read.
   */
  async listRecent(db: KbPagesDb, args: { tenantId: string; spaceId: string; limit: number }): Promise<KbRecentActivity> {
    const { tenantId, spaceId, limit } = args;
    const live = Prisma.sql`
        FROM kb_pages p
        JOIN kb_page_versions v ON v.tenant_id = p.tenant_id AND v.page_id = p.id AND v.version = p.version
       WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.deleted_at IS NULL`;
    const rows = await db.$queryRaw<
      Array<{
        agent_updates_24h: number;
        id: string | null;
        short_id: string | null;
        title: string | null;
        updated_at: Date | null;
        actor_id: string | null;
        source: string | null;
        actor_client: string | null;
        mission_ref: string | null;
      }>
    >(Prisma.sql`
      WITH recent AS (
        SELECT p.id, p.short_id, p.title, p.updated_at, v.actor_id, v.source::text AS source, v.actor_client, v.mission_ref
          ${live}
         ORDER BY p.updated_at DESC, p.id DESC
         LIMIT ${limit}
      ), agent AS (
        SELECT count(*)::int AS agent_updates_24h
          ${live}
           AND p.updated_at >= ${NOW_UTC} - interval '24 hours' AND v.source = 'agent'::"KbSource"
      )
      SELECT a.agent_updates_24h, r.id, r.short_id, r.title, r.updated_at, r.actor_id, r.source, r.actor_client, r.mission_ref
        FROM agent a
        LEFT JOIN recent r ON TRUE
       ORDER BY r.updated_at DESC, r.id DESC`);
    const items: KbRecentPageRow[] = [];
    for (const r of rows) {
      if (r.id === null) continue;
      items.push({
        id: r.id,
        shortId: r.short_id as string,
        title: r.title as string,
        updatedAt: r.updated_at as Date,
        actorId: r.actor_id as string,
        source: r.source as KbSourceName,
        actorClient: r.actor_client,
        missionRef: r.mission_ref,
      });
    }
    return { items, agentUpdates24h: rows[0]?.agent_updates_24h ?? 0 };
  }
}
