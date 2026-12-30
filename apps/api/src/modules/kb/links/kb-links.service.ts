import { Injectable } from "@nestjs/common";
import { isStorableText } from "../content/text-storable.js";
import type { KbBacklink, KbBacklinkList, KbSpecPage, KbSpecPageList } from "../kb.contract.js";
import { kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { callerSlotKey, KB_LINK_READS_IN_FLIGHT_PER_USER, KbInFlightCounter } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import { pageUrlPath } from "../pages/kb-page-url.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KbLinkedPageRow, KbLinkKeyset, KbLinksRepository } from "./kb-links.repository.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPEC_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[0-9]{1,9}$/;
const CURSOR_AT_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const MAX_CURSOR_LENGTH = 200;
const MAX_SPEC_REF_LENGTH = 64;
/** Page size of the two link lists: each row of a backlink page reads the source content for its snippet. */
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
/** AC-29 (and ALY-54 AC-08 for the spec's pages): the context of a link holds at most this many characters. */
export const KB_SNIPPET_MAX_CHARS = 160;

export interface LinkListInput {
  limit?: unknown;
  cursor?: unknown;
}

/**
 * Backlinks of a page and the spec-side list of pages (ALY-42 AC-29, AC-50, BR-08, D-17). Both are
 * derived from the `kb_links` rows written by the `links` save hook; nothing is parsed here.
 *
 * Authorization order (D-04): resolve the page (or the spec) as the viewer, read check
 * (KB_NOT_FOUND, identical for malformed, unknown, unreadable and trashed-for-non-writers), then the
 * rows, filtered by the viewer's read on BOTH ends IN SQL and paged AFTER that filter with a keyset
 * cursor (`updated_at DESC, id DESC`). A spec is readable like a mission ref: live, live project and
 * team, the caller's team or `projects:manage`, and `projects:select` or `projects:manage`.
 *
 * Responses carry `short_id`, `url_path` and `space_kind` (AC-50). A caller has at most
 * `KB_LINK_READS_IN_FLIGHT_PER_USER` reads in flight per instance (429 `concurrent_writes`, the
 * name the other in-flight caps use); the principal load runs inside the slot.
 */
@Injectable()
export class KbLinksService {
  private readonly inFlight = new KbInFlightCounter();

  constructor(
    private readonly resolver: KbPageResolver,
    private readonly repository: KbLinksRepository,
  ) {}

  async backlinks(
    caller: { tenantId: string; userId: string },
    loadPrincipal: () => Promise<KbPrincipal>,
    pageRef: unknown,
    input: LinkListInput = {},
  ): Promise<KbBacklinkList> {
    return this.withSlot(caller, async () => {
      const principal = await loadPrincipal();
      const resolved = await this.resolver.resolveReadable(principal, pageRef);
      const after = parseCursor(input.cursor);
      const limit = parseLimit(input.limit);
      const rows = await this.repository.listBacklinks(principal, {
        targetPageId: resolved.page.id,
        targetShortId: resolved.page.shortId,
        after,
        limit: limit + 1,
      });
      const more = rows.length > limit;
      const slice = more ? rows.slice(0, limit) : rows;
      return {
        page_id: resolved.page.id,
        items: slice.map((row): KbBacklink => ({ ...identity(row), title: row.title, snippet: clampSnippet(row.snippet) })),
        next_cursor: more ? encodeCursor(slice[slice.length - 1]) : null,
      };
    });
  }

  async specPages(
    caller: { tenantId: string; userId: string },
    loadPrincipal: () => Promise<KbPrincipal>,
    specRef: unknown,
    input: LinkListInput = {},
  ): Promise<KbSpecPageList> {
    return this.withSlot(caller, async () => {
      const principal = await loadPrincipal();
      const spec = await this.resolveSpec(principal, specRef);
      if (spec === null) throw kbNotFound();
      const after = parseCursor(input.cursor);
      const limit = parseLimit(input.limit);
      const rows = await this.repository.listSpecPages(principal, { specId: spec.id, specKey: spec.key, after, limit: limit + 1 });
      const more = rows.length > limit;
      const slice = more ? rows.slice(0, limit) : rows;
      return {
        spec_id: spec.id,
        items: slice.map(
          (row): KbSpecPage => ({
            ...identity(row),
            title: row.title,
            updated_at: row.updatedAt.toISOString(),
            snippet: clampSnippet(row.snippet),
          }),
        ),
        next_cursor: more ? encodeCursor(slice[slice.length - 1]) : null,
      };
    });
  }

  private async resolveSpec(principal: KbPrincipal, ref: unknown): Promise<{ id: string; key: string } | null> {
    if (!principal.active || typeof ref !== "string" || ref.length === 0 || ref.length > MAX_SPEC_REF_LENGTH) return null;
    if (!isStorableText(ref)) return null;
    if (!principal.permissions.has("projects:select") && !principal.permissions.has("projects:manage")) return null;
    if (UUID_PATTERN.test(ref)) return this.repository.findReadableSpec(principal, { id: ref.toLowerCase() });
    if (SPEC_KEY_PATTERN.test(ref)) return this.repository.findReadableSpec(principal, { key: ref });
    return null;
  }

  private withSlot<T>(caller: { tenantId: string; userId: string }, run: () => Promise<T>): Promise<T> {
    return this.inFlight.run(
      callerSlotKey(caller),
      KB_LINK_READS_IN_FLIGHT_PER_USER,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "Too many link lists are in progress. Retry shortly.",
        }),
      run,
    );
  }
}

function identity(row: KbLinkedPageRow) {
  return {
    id: row.id,
    short_id: row.shortId,
    url_path: pageUrlPath({ descriptor: { kind: row.spaceKind }, projectKey: row.projectKey }, row.title, row.shortId),
    space_kind: row.spaceKind,
  };
}

/** At most 160 UTF-16 units, never splitting a surrogate pair. */
export function clampSnippet(text: string): string {
  if (text.length <= KB_SNIPPET_MAX_CHARS) return text;
  let end = KB_SNIPPET_MAX_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function parseLimit(raw: unknown): number {
  const n = typeof raw === "string" && /^[0-9]{1,6}$/.test(raw) ? Number(raw) : typeof raw === "number" ? raw : NaN;
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

export function encodeCursor(row: Pick<KbLinkedPageRow, "updatedAt" | "id">): string {
  return Buffer.from(JSON.stringify([row.updatedAt.toISOString(), row.id]), "utf8").toString("base64url");
}

/** Absent cursor is the first page; a malformed one is KB_NOT_FOUND (never a validation error). */
function parseCursor(raw: unknown): KbLinkKeyset | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) throw kbNotFound();
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw kbNotFound();
  }
  if (!Array.isArray(decoded) || decoded.length !== 2) throw kbNotFound();
  const [updatedAt, id] = decoded as [unknown, unknown];
  if (typeof updatedAt !== "string" || !CURSOR_AT_PATTERN.test(updatedAt)) throw kbNotFound();
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) throw kbNotFound();
  if (Number.isNaN(Date.parse(updatedAt))) throw kbNotFound();
  return { updatedAt, id: id.toLowerCase() };
}
