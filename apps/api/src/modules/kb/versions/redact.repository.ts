import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import type { KbPagesDb } from "../pages/kb-pages.repository.js";
import { KB_SUBTREE_MAX_DEPTH } from "../pages/save-hooks.js";
import { readableSpacesWhere } from "../policy/readable-space-ids.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";

/** Levels of copies of copies followed by the copy list (a cycle is cut by this bound too). */
const COPY_CHAIN_DEPTH = 16;

export interface KbCopyRef {
  id: string;
  shortId: string;
}

/**
 * Statements the redaction (ALY-42.20) needs beyond the version-row primitive of `KbVersionsRepository`.
 * Raw SQL, tenant scoped, every value bound; no statement here ever receives or returns the redacted text.
 */
@Injectable()
export class KbRedactRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Drops the WHOLE revision log of the page. The log keeps only sha256 hashes of the content of past
   * revisions: a hash of text that contained the redacted string would let anyone holding a guess
   * confirm it (and a base check against it is no longer meaningful). The caller records the hash of the
   * new current revision afterwards; an older revision then answers KB_STALE_REVISION (log miss).
   */
  async deleteRevisionLog(tx: KbPagesDb, tenantId: string, pageId: string): Promise<number> {
    return tx.$executeRaw(Prisma.sql`
      DELETE FROM kb_page_revisions WHERE tenant_id = ${tenantId} AND page_id = ${pageId}`);
  }

  /** The page's search chunks (full text and, later, embeddings) are derived from the old text: removed, rebuilt by the reindex. */
  async deleteChunks(tx: KbPagesDb, tenantId: string, pageId: string): Promise<number> {
    return tx.$executeRaw(Prisma.sql`
      DELETE FROM kb_chunks WHERE tenant_id = ${tenantId} AND page_id = ${pageId}`);
  }

  /**
   * Chunks of the page and of every LIVE descendant (a title change alters the indexed breadcrumb of the
   * whole subtree). One set-based statement: bounded recursive CTE (64 levels, the cycle-trigger bound),
   * tenant and space scoped, trashed rows not followed (search reads live rows only).
   */
  async deleteSubtreeChunks(tx: KbPagesDb, args: { tenantId: string; spaceId: string; rootPageId: string }): Promise<number> {
    return tx.$executeRaw(Prisma.sql`
      WITH RECURSIVE subtree(id, depth) AS (
        SELECT p.id, 0 FROM kb_pages p
         WHERE p.tenant_id = ${args.tenantId} AND p.space_id = ${args.spaceId} AND p.id = ${args.rootPageId}
        UNION ALL
        SELECT c.id, s.depth + 1
          FROM kb_pages c
          JOIN subtree s ON c.parent_id = s.id
         WHERE c.tenant_id = ${args.tenantId} AND c.space_id = ${args.spaceId}
           AND c.deleted_at IS NULL AND s.depth < ${KB_SUBTREE_MAX_DEPTH}
      )
      DELETE FROM kb_chunks
       WHERE tenant_id = ${args.tenantId} AND space_id = ${args.spaceId}
         AND page_id IN (SELECT id FROM subtree)`);
  }

  /** Server-side cancel of a runaway statement (transaction local), so the work stops when the client gave up. */
  async setStatementTimeout(tx: KbPagesDb, ms: number): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${String(ms)}, true)`);
  }

  /**
   * Live pages whose `copied_from` chain starts at `pageId` (copies, copies of copies, ...) in spaces the
   * caller can read right now (`readableSpacesWhere`, the policy of every read). At most `limit`, by id.
   * A copy event is `page_id` = the copy, `related_page_id` = the source (migration 202610111900).
   */
  async listReadableCopies(principal: KbPrincipal, pageId: string, limit: number): Promise<KbCopyRef[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; short_id: string }>>(Prisma.sql`
      WITH RECURSIVE chain(page_id, depth) AS (
        SELECT e.page_id, 1
          FROM kb_page_events e
         WHERE e.tenant_id = ${principal.tenantId} AND e.type = 'copied_from' AND e.related_page_id = ${pageId}
        UNION
        SELECT e.page_id, c.depth + 1
          FROM kb_page_events e
          JOIN chain c ON e.related_page_id = c.page_id
         WHERE e.tenant_id = ${principal.tenantId} AND e.type = 'copied_from' AND c.depth < ${COPY_CHAIN_DEPTH}
      )
      SELECT DISTINCT pg.id, pg.short_id
        FROM chain c
        JOIN kb_pages pg ON pg.id = c.page_id AND pg.tenant_id = ${principal.tenantId}
        JOIN kb_spaces s ON s.id = pg.space_id AND s.tenant_id = pg.tenant_id
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
       WHERE pg.deleted_at IS NULL AND pg.id <> ${pageId}
         AND ${readableSpacesWhere(principal)}
       ORDER BY pg.id
       LIMIT ${limit}`);
    return rows.map((r) => ({ id: r.id, shortId: r.short_id }));
  }
}
