import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";

export interface KbUsageRow {
  space_id: string;
  space_kind: "company" | "project" | "personal";
  project_key: string | null;
  owner_user_id: string | null;
  orphaned: boolean;
  page_count: number;
  trashed_page_count: number;
  attachment_count: number;
  attachment_bytes: number;
}

interface RawRow extends Omit<KbUsageRow, "page_count" | "trashed_page_count" | "attachment_count" | "attachment_bytes"> {
  page_count: bigint | number;
  trashed_page_count: bigint | number;
  attachment_count: bigint | number;
  attachment_bytes: bigint | number;
}

/**
 * Prisma queries only. Content free by construction: the statement selects ids, kinds, counters and
 * the project key; it never reads titles, content or filenames. Tenant scoped (tenant from the token).
 * Soft-deleted spaces (`deleted_at` set, in the purge path) are excluded from rows and totals: only
 * live spaces and their attachments count (D-126).
 * One set-based statement: pages and attachments are aggregated once per space in derived tables.
 * Attachment bytes count ready and pending rows (D-126).
 */
@Injectable()
export class KbUsageRepository {
  constructor(private readonly prisma: PrismaService) {}

  async aggregate(tenantId: string): Promise<KbUsageRow[]> {
    const rows = await this.prisma.$queryRaw<RawRow[]>(Prisma.sql`
      SELECT s.id AS space_id,
             s.kind::text AS space_kind,
             p.key AS project_key,
             s.owner_user_id,
             (s.orphaned_at IS NOT NULL) AS orphaned,
             COALESCE(pg.live, 0) AS page_count,
             COALESCE(pg.trashed, 0) AS trashed_page_count,
             COALESCE(att.n, 0) AS attachment_count,
             COALESCE(att.bytes, 0) AS attachment_bytes
        FROM kb_spaces s
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN (
          SELECT space_id,
                 count(*) FILTER (WHERE deleted_at IS NULL) AS live,
                 count(*) FILTER (WHERE deleted_at IS NOT NULL) AS trashed
            FROM kb_pages
           WHERE tenant_id = ${tenantId}
           GROUP BY space_id
        ) pg ON pg.space_id = s.id
        LEFT JOIN (
          SELECT kp.space_id, count(*) AS n, sum(a.size_bytes)::bigint AS bytes
            FROM kb_attachments a
            JOIN kb_pages kp ON kp.id = a.page_id AND kp.tenant_id = a.tenant_id
           WHERE a.tenant_id = ${tenantId} AND a.status IN ('ready', 'pending')
           GROUP BY kp.space_id
        ) att ON att.space_id = s.id
       WHERE s.tenant_id = ${tenantId} AND s.deleted_at IS NULL
       ORDER BY s.kind::text, p.key NULLS FIRST, s.created_at, s.id`);
    return rows.map((r) => ({
      ...r,
      page_count: Number(r.page_count),
      trashed_page_count: Number(r.trashed_page_count),
      attachment_count: Number(r.attachment_count),
      attachment_bytes: Number(r.attachment_bytes),
    }));
  }
}
