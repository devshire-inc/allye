import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { readableSpacesWhere } from "../policy/readable-space-ids.js";

/** Anything that runs raw SQL: PrismaService or a transaction client. */
export type KbLinksDb = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

export interface KbLinkedPageRow {
  id: string;
  shortId: string;
  title: string;
  updatedAt: Date;
  spaceKind: "company" | "project" | "personal";
  projectKey: string | null;
  /** The bounded context around the link (backlinks and spec pages). */
  snippet: string;
}

interface LinkedPageSqlRow {
  id: string;
  short_id: string;
  title: string;
  updated_at: Date;
  space_kind: "company" | "project" | "personal";
  project_key: string | null;
  snippet: string | null;
}

export interface KbLinkKeyset {
  /** ISO instant of the last item's `updated_at` (timestamp(3), UTC). */
  updatedAt: string;
  id: string;
}

/** Characters of the context window read around the link; the answer is clamped to 160 again in the service. */
export const SNIPPET_CHARS = 160;
const SNIPPET_LEAD_CHARS = 60;
/** Database-side cancel of one link read statement, and the transaction bound around the two. */
const READ_STATEMENT_TIMEOUT_MS = 5_000;
const READ_TX_TIMEOUT_MS = 12_000;

/**
 * SQL of the link rows (ALY-42 AC-28, AC-29, D-17). Every statement is tenant scoped and bound
 * parameters only.
 *
 * READ FILTER (AC-29, BR-03): both ends are checked IN SQL with `readableSpacesWhere` (the set form of
 * `canRead`): the source page's space and the target page's space, each a live page of a readable
 * space; a personal space of another user, an orphaned one, a deleted or foreign project or team and
 * trashed pages never appear. The keyset page is taken AFTER that filter, so a page is always full
 * when more rows exist and the cursor never reveals filtered rows.
 */
@Injectable()
export class KbLinksRepository {
  constructor(private readonly prisma: PrismaService) {}

  get client(): PrismaService {
    return this.prisma;
  }

  // -------------------------------------------------------------------------------------------
  // resolution (outside the transaction, as the author)
  // -------------------------------------------------------------------------------------------

  /**
   * Ids of the LIVE pages with these short ids that the principal can read: the set form of the page
   * resolver (`resolve` + `canRead`) in one statement; a trashed page counts as unreadable here.
   */
  async resolvePageIds(principal: KbPrincipal, shortIds: readonly string[]): Promise<string[]> {
    if (shortIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT pg.id
        FROM kb_pages pg
        JOIN kb_spaces s ON s.id = pg.space_id AND s.tenant_id = pg.tenant_id
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
       WHERE pg.tenant_id = ${principal.tenantId}
         AND pg.short_id = ANY(${[...shortIds]}::text[])
         AND pg.deleted_at IS NULL
         AND ${readableSpacesWhere(principal)}`);
    return rows.map((row) => row.id);
  }

  /**
   * Ids of the specs with these keys that the principal can read: a live spec of a live project of
   * the tenant whose team is live and is one of the caller's teams, or the caller holds
   * `projects:manage` (the predicate of `MissionRefRepository` and the projects module). The caller
   * checks `projects:select` / `projects:manage` first. Read-only access to the specs table.
   */
  async resolveSpecIds(principal: KbPrincipal, keys: readonly string[]): Promise<string[]> {
    if (keys.length === 0) return [];
    const rows = await this.prisma.spec.findMany({
      where: {
        tenant_id: principal.tenantId,
        key: { in: [...keys] },
        deleted_at: null,
        project: this.projectFilter(principal),
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /**
   * A spec by UUID or key, readable by the principal (404 otherwise). The key comes back with the id:
   * the route also accepts the UUID, and the snippet of the spec's pages is found by its `@KEY` mention.
   */
  async findReadableSpec(
    principal: KbPrincipal,
    ref: { id: string } | { key: string },
  ): Promise<{ id: string; key: string } | null> {
    return this.prisma.spec.findFirst({
      where: {
        tenant_id: principal.tenantId,
        ...("id" in ref ? { id: ref.id } : { key: ref.key }),
        deleted_at: null,
        project: this.projectFilter(principal),
      },
      select: { id: true, key: true },
    });
  }

  private projectFilter(principal: KbPrincipal) {
    return {
      tenant_id: principal.tenantId,
      deleted_at: null,
      team: { deleted_at: null },
      ...(principal.permissions.has("projects:manage") ? {} : { team_id: { in: [...principal.teamIds] } }),
    };
  }

  // -------------------------------------------------------------------------------------------
  // write (in the save transaction)
  // -------------------------------------------------------------------------------------------

  /**
   * Diff of the link rows of one source page, idempotent, at most three statements whatever the
   * number of targets.
   *
   * DELETE only what the AUTHOR can see: a row is removed when its target is not in the wanted set
   * AND the author can read that target now (a live page of a space `readableSpacesWhere(author)`
   * accepts, or a spec of the author's teams, the predicate of `resolveSpecIds`). A row whose target
   * the author cannot read (another team's spec, an unreadable space, a TRASHED page) is KEPT: it was
   * never created by this author's text (AC-53, unresolved target = no row) and an author who cannot
   * see it cannot have removed it from the text. Consequence: a target that is trashed and restored
   * keeps its inbound rows, and a save by a user with fewer rights never erases the links of others.
   *
   * INSERT the missing rows: page targets are selected with `FOR KEY SHARE`, so a concurrent purge of
   * a target waits for this transaction (or the target is skipped) instead of failing the foreign
   * key; a target that is gone, trashed, another tenant's or the source itself is not inserted.
   */
  async replaceLinks(
    tx: KbLinksDb,
    args: {
      tenantId: string;
      sourcePageId: string;
      pageIds: readonly string[];
      specIds: readonly string[];
      author: KbPrincipal;
    },
  ): Promise<void> {
    const { tenantId, sourcePageId, author } = args;
    const pageIds = [...args.pageIds];
    const specIds = [...args.specIds];
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM kb_links l
       WHERE l.tenant_id = ${tenantId} AND l.source_page_id = ${sourcePageId}
         AND NOT (
           (l.target_page_id IS NOT NULL AND l.target_page_id = ANY(${pageIds}::text[]))
           OR (l.target_spec_id IS NOT NULL AND l.target_spec_id = ANY(${specIds}::text[]))
         )
         AND (
           (l.target_page_id IS NOT NULL AND EXISTS (
             SELECT 1
               FROM kb_pages tpg
               JOIN kb_spaces s ON s.id = tpg.space_id AND s.tenant_id = tpg.tenant_id
               LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
               LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
              WHERE tpg.tenant_id = l.tenant_id AND tpg.id = l.target_page_id AND tpg.deleted_at IS NULL
                AND ${readableSpacesWhere(author)}
           ))
           OR (l.target_spec_id IS NOT NULL AND ${readableSpecOfLink(author)})
         )`);
    if (pageIds.length > 0) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO kb_links (id, tenant_id, source_page_id, target_page_id)
        SELECT gen_random_uuid()::text, ${tenantId}, ${sourcePageId}, tp.id
          FROM (
            SELECT id FROM kb_pages
             WHERE tenant_id = ${tenantId} AND id = ANY(${pageIds}::text[])
               AND id <> ${sourcePageId} AND deleted_at IS NULL
               FOR KEY SHARE
          ) tp
        ON CONFLICT DO NOTHING`);
    }
    if (specIds.length > 0) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO kb_links (id, tenant_id, source_page_id, target_spec_id)
        SELECT gen_random_uuid()::text, ${tenantId}, ${sourcePageId}, spec_id
          FROM unnest(${specIds}::text[]) AS spec_id
        ON CONFLICT DO NOTHING`);
    }
  }

  // -------------------------------------------------------------------------------------------
  // reads (viewer filtered in SQL)
  // -------------------------------------------------------------------------------------------

  /**
   * Pages that link to `targetPageId` (rows of `kb_links.target_page_id`), newest edit first
   * (`updated_at DESC, id DESC`), keyset paged after the read filter of BOTH ends.
   *
   * Two statements inside one short transaction with a statement timeout: (1) the keyset page, with
   * NO content column (the sort candidates never detoast `content_md`); (2) the snippet, for the ids
   * of that page only, each re-checked as a live page of a readable space (`readableSnippetSource`:
   * under READ COMMITTED a page trashed or made unreadable between the two statements gives no text,
   * ALY-54): a window of `SNIPPET_CHARS` characters around the first literal
   * `kb-page:<short_id>` in the source content (the start of the page when the literal is not found,
   * e.g. an upper-cased scheme or a percent-encoded one), whitespace collapsed; linear (`strpos`,
   * `substr`) and bounded by the 500,000 character content cap times the page size (at most 50).
   * Storing the snippet offset at write time is a possible later optimization (needs a column).
   */
  async listBacklinks(
    principal: KbPrincipal,
    args: { targetPageId: string; targetShortId: string; after: KbLinkKeyset | null; limit: number },
  ): Promise<KbLinkedPageRow[]> {
    const { targetPageId, targetShortId, after, limit } = args;
    const needle = `kb-page:${targetShortId}`;
    return this.withReadBudget(async (db) => {
      const hits = await db.$queryRaw<LinkedPageSqlRow[]>(Prisma.sql`
        SELECT src.id, src.short_id, src.title, src.updated_at,
               s.kind::text AS space_kind, p.key AS project_key, NULL::text AS snippet
          FROM kb_links l
          JOIN kb_pages src ON src.id = l.source_page_id AND src.tenant_id = l.tenant_id
          JOIN kb_spaces s ON s.id = src.space_id AND s.tenant_id = src.tenant_id
          LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
          LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
         WHERE l.tenant_id = ${principal.tenantId}
           AND l.target_page_id = ${targetPageId}
           AND src.deleted_at IS NULL
           AND ${readableSpacesWhere(principal)}
           AND EXISTS (
             SELECT 1
               FROM kb_pages tpg
               JOIN kb_spaces s ON s.id = tpg.space_id AND s.tenant_id = tpg.tenant_id
               LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
               LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
              WHERE tpg.tenant_id = l.tenant_id AND tpg.id = l.target_page_id AND tpg.deleted_at IS NULL
                AND ${readableSpacesWhere(principal)}
           )
           AND ${keysetClause(after, Prisma.raw("src"))}
         ORDER BY src.updated_at DESC, src.id DESC
         LIMIT ${limit}`);
      if (hits.length === 0) return [];
      const snippets = await db.$queryRaw<Array<{ id: string; snippet: string | null }>>(Prisma.sql`
        SELECT c.id,
               btrim(regexp_replace(
                 substr(c.content_md, GREATEST(strpos(c.content_md, ${needle}::text) - ${SNIPPET_LEAD_CHARS}::int, 1), ${SNIPPET_CHARS}::int),
                 '[[:space:]]+', ' ', 'g')) AS snippet
          ${readableSnippetSource(principal, hits.map((h) => h.id))}`);
      const byId = new Map(snippets.map((r) => [r.id, r.snippet ?? ""]));
      return hits.map((h) => toRow({ ...h, snippet: byId.get(h.id) ?? "" }));
    });
  }

  /**
   * Pages that mention the spec, same filter, order, paging and statements as the backlinks (ALY-54
   * AC-08). Statement 1 filters BOTH ends in SQL: the source page's space (`readableSpacesWhere`) and
   * the spec (`readableSpecOfLink`, the set form of `findReadableSpec`), even though the caller already
   * resolved the spec as the viewer. Statement 2 reads the snippet for the ids of that page only, each
   * re-checked like the backlinks (`readableSnippetSource`): a window of `SNIPPET_CHARS` characters
   * starting `SNIPPET_LEAD_CHARS` before the first textual `@KEY` occurrence that link-extract's mention
   * grammar accepts (`specMentionPattern`: `@ALY-4` is never found inside `@ALY-42`, a task key
   * `@ALY-4.3` or a URL; Markdown is not parsed, so a mention inside code can come first), the start of
   * the page when there is none; whitespace collapsed.
   * The search is one anchored, non-greedy POSIX regular expression (`substring ... from`, every
   * PostgreSQL major), linear in the content and bounded like the backlinks by the content cap times
   * the page size.
   */
  async listSpecPages(
    principal: KbPrincipal,
    args: { specId: string; specKey: string; after: KbLinkKeyset | null; limit: number },
  ): Promise<KbLinkedPageRow[]> {
    const { specId, specKey, after, limit } = args;
    const needleChars = `@${specKey}`.length;
    return this.withReadBudget(async (db) => {
      const hits = await db.$queryRaw<LinkedPageSqlRow[]>(Prisma.sql`
        SELECT src.id, src.short_id, src.title, src.updated_at,
               s.kind::text AS space_kind, p.key AS project_key, NULL::text AS snippet
          FROM kb_links l
          JOIN kb_pages src ON src.id = l.source_page_id AND src.tenant_id = l.tenant_id
          JOIN kb_spaces s ON s.id = src.space_id AND s.tenant_id = src.tenant_id
          LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
          LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
         WHERE l.tenant_id = ${principal.tenantId}
           AND l.target_spec_id = ${specId}
           AND src.deleted_at IS NULL
           AND ${readableSpacesWhere(principal)}
           AND ${readableSpecOfLink(principal)}
           AND ${keysetClause(after, Prisma.raw("src"))}
         ORDER BY src.updated_at DESC, src.id DESC
         LIMIT ${limit}`);
      if (hits.length === 0) return [];
      // length(match) is the 1-based position of the mention's last character; no match -> NULL -> start of page
      const snippets = await db.$queryRaw<Array<{ id: string; snippet: string | null }>>(Prisma.sql`
        SELECT c.id,
               btrim(regexp_replace(
                 substr(c.content_md,
                        GREATEST(COALESCE(length(substring(c.content_md from ${specMentionPattern(specKey)}::text)) - ${needleChars}::int + 1, 1)
                                 - ${SNIPPET_LEAD_CHARS}::int, 1),
                        ${SNIPPET_CHARS}::int),
                 '[[:space:]]+', ' ', 'g')) AS snippet
          ${readableSnippetSource(principal, hits.map((h) => h.id))}`);
      const byId = new Map(snippets.map((r) => [r.id, r.snippet ?? ""]));
      return hits.map((h) => toRow({ ...h, snippet: byId.get(h.id) ?? "" }));
    });
  }

  /**
   * A short transaction whose statements run under `SET LOCAL statement_timeout` (a runaway read is
   * cancelled by the database, not left to hold a pooled connection).
   */
  private withReadBudget<T>(run: (db: KbLinksDb) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${String(READ_STATEMENT_TIMEOUT_MS)}, true)`);
        return run(tx);
      },
      { timeout: READ_TX_TIMEOUT_MS },
    );
  }
}

/**
 * The spec end of a link row (alias `l`) is readable by the principal: the set form of
 * `findReadableSpec` — a projects read permission, a live spec of a live project and team of the
 * tenant, one of the principal's teams or `projects:manage`.
 */
function readableSpecOfLink(principal: KbPrincipal): Prisma.Sql {
  const manage = principal.permissions.has("projects:manage");
  const specRead = manage || principal.permissions.has("projects:select");
  return Prisma.sql`(${specRead}::boolean AND EXISTS (
             SELECT 1
               FROM specs sp
               JOIN projects sprj ON sprj.id = sp.project_id AND sprj.tenant_id = sp.tenant_id
               JOIN teams stm ON stm.id = sprj.team_id AND stm.tenant_id = sprj.tenant_id
              WHERE sp.tenant_id = l.tenant_id AND sp.id = l.target_spec_id AND sp.deleted_at IS NULL
                AND sprj.deleted_at IS NULL AND stm.deleted_at IS NULL
                AND (${manage}::boolean OR sprj.team_id = ANY(${[...principal.teamIds]}::text[]))
           ))`;
}

/**
 * FROM/WHERE of a snippet statement: the given page ids (alias `c`), each a LIVE page of a space the
 * principal can read (`readableSpacesWhere` over the aliases s, p, t, as in the list statements).
 */
function readableSnippetSource(principal: KbPrincipal, pageIds: readonly string[]): Prisma.Sql {
  return Prisma.sql`FROM kb_pages c
          JOIN kb_spaces s ON s.id = c.space_id AND s.tenant_id = c.tenant_id
          LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
          LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
         WHERE c.tenant_id = ${principal.tenantId} AND c.id = ANY(${[...pageIds]}::text[])
           AND c.deleted_at IS NULL
           AND ${readableSpacesWhere(principal)}`;
}

/**
 * POSIX (ARE) pattern for `substring(text from pattern)`: the shortest prefix of the content that ends
 * with the first textual `@KEY` occurrence link-extract's mention grammar accepts (`MENTION` in
 * content-guard/link-extract.ts: at the start or after a character that is not a letter, digit, `@`,
 * `.`, `/`, `:`, `=`, `?`, `&`, `#` or `-`; not followed by a letter, digit, `-` or `.<digit>`).
 * Markdown is not parsed: a mention inside code can match first, and `_` is accepted on both sides so
 * the emphasis `_@ALY-42_` matches (link-extract sees the text inside the emphasis; an intraword `_` is
 * a harmless false positive).
 *
 * Cost: the preceding character is CONSUMED (`(?:.*?[^...])??`) instead of a lookbehind, so the only
 * lookaround is checked where `@KEY` itself matched; a lookaround reachable at every position would
 * turn every step of PostgreSQL's DFA into a cache miss over the whole content. `??` keeps the whole
 * expression non-greedy (shortest match = first mention). `.` and `[^...]` match newlines in an ARE by
 * default. The key is escaped although a spec key (`[A-Z][A-Z0-9]{1,9}-[0-9]{1,9}`) holds no metacharacter.
 */
export function specMentionPattern(specKey: string): string {
  const key = specKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `^(?:.*?[^A-Za-z0-9@./:=?&#-])??@${key}(?![A-Za-z0-9-]|\\.[0-9])`;
}

function keysetClause(after: KbLinkKeyset | null, alias: Prisma.Sql): Prisma.Sql {
  if (after === null) return Prisma.sql`TRUE`;
  return Prisma.sql`(${alias}.updated_at, ${alias}.id) < (${after.updatedAt}::timestamp, ${after.id})`;
}

function toRow(row: LinkedPageSqlRow): KbLinkedPageRow {
  return {
    id: row.id,
    shortId: row.short_id,
    title: row.title,
    updatedAt: row.updated_at,
    spaceKind: row.space_kind,
    projectKey: row.project_key,
    snippet: row.snippet ?? "",
  };
}
