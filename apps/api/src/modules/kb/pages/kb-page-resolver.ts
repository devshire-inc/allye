import { Injectable } from "@nestjs/common";
import { isValidShortId, parseShortIdFromPath } from "../domain/short-id.js";
import { kbNotFound } from "../kb.errors.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbCapabilities, KbPrincipal } from "../policy/kb-policy.types.js";
import { pageUrlPath } from "./kb-page-url.js";
import { KbPagesRepository, KbPageWithSpace } from "./kb-pages.repository.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `/kb/<space-key>/<slug>-<short_id>` or `/kb/<space-key>/<short_id>`, nothing else. */
const URL_PATH_PATTERN = /^\/kb\/[^/]+\/[^/]+\/?$/;
const MAX_REF_LENGTH = 64;
const MAX_PATH_LENGTH = 512;

export interface ResolveOptions {
  /** Read `content_md` as well (default false: the content is the heavy column). */
  includeContent?: boolean;
  /**
   * Also read the source of a copy, filtered in the same SQL by the CALLER's read right (ALY-54 AC-06).
   * Only the page read routes ask for it.
   */
  copiedFrom?: boolean;
}

export interface ResolvedPage extends KbPageWithSpace {
  capabilities: KbCapabilities;
}

export interface ResolvedByUrl extends ResolvedPage {
  /** The canonical `/kb/<space-key>/<slug>-<short_id>` of the page right now. */
  urlPath: string;
  /** `false` when the requested path differs from `urlPath` (a rename, a move or another slug/key). */
  canonical: boolean;
}

/**
 * Page resolver: step 1 of the authorization order of every kb route (ALY-42 D-04, BR-13).
 *
 *   resolve (this class) -> canRead else KB_NOT_FOUND -> canWrite/canDelete else KB_FORBIDDEN -> validate
 *
 * A page is addressed by its UUID or its 10-character short id, in a path, a query or a body. The
 * value is looked up in ONE query inside the caller's tenant with an exact, case-sensitive match on
 * the unique index. A value that is neither shape is never sent to the database and never a 400 or
 * 422: ids are plain strings in the DTOs. Slug and space key of a URL are never used for lookup.
 * Unknown, malformed, other tenant, unreadable, another user's personal page (a tenant admin
 * included), an orphaned personal space and a trashed page for a caller who cannot write all end in
 * the same `kbNotFound()` (one body, no id echoed).
 */
@Injectable()
export class KbPageResolver {
  constructor(private readonly pages: KbPagesRepository) {}

  /** Lookup only: the page and its space inside the tenant, or null. No policy is applied. */
  async resolve(principal: KbPrincipal, ref: unknown, options: ResolveOptions = {}): Promise<KbPageWithSpace | null> {
    if (!principal.active || typeof ref !== "string" || ref.length === 0 || ref.length > MAX_REF_LENGTH) return null;
    const includeContent = options.includeContent === true;
    const lookup = options.copiedFrom === true ? { includeContent, copiedFromReadableBy: principal } : { includeContent };
    if (UUID_PATTERN.test(ref)) {
      return this.pages.findPage(principal.tenantId, { id: ref.toLowerCase() }, lookup);
    }
    if (isValidShortId(ref)) {
      return this.pages.findPage(principal.tenantId, { shortId: ref }, lookup);
    }
    return null;
  }

  /**
   * Resolve plus the read check: returns the page with the caller's capabilities or throws
   * `KB_NOT_FOUND`. A trashed page is visible only to a caller who can write.
   */
  async resolveReadable(principal: KbPrincipal, ref: unknown, options: ResolveOptions = {}): Promise<ResolvedPage> {
    const found = await this.resolve(principal, ref, options);
    if (!found) throw kbNotFound();
    return this.authorizeRead(principal, found);
  }

  /**
   * AC-49: `/kb/<space-key>/<slug>-<short_id>` or `/kb/<space-key>/<short_id>`; only the short id is used.
   * Serves only the page read route, so it also reads the copy source for the caller (ALY-54 AC-06).
   */
  async resolveByUrlPath(principal: KbPrincipal, path: unknown): Promise<ResolvedByUrl> {
    if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LENGTH) throw kbNotFound();
    const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
    if (!URL_PATH_PATTERN.test(withoutQuery)) throw kbNotFound();
    const shortId = parseShortIdFromPath(withoutQuery);
    if (shortId === null) throw kbNotFound();
    const found = await this.resolve(principal, shortId, { includeContent: true, copiedFrom: true });
    if (!found) throw kbNotFound();
    const resolved = this.authorizeRead(principal, found);
    const urlPath = pageUrlPath(found.space, found.page.title, found.page.shortId);
    const requested = withoutQuery.endsWith("/") ? withoutQuery.slice(0, -1) : withoutQuery;
    return { ...resolved, urlPath, canonical: requested === urlPath };
  }

  private authorizeRead(principal: KbPrincipal, found: KbPageWithSpace): ResolvedPage {
    const capabilities = capabilitiesOf(principal, found.space.descriptor);
    if (!capabilities.read) throw kbNotFound();
    if (found.page.deletedAt !== null && !capabilities.write) throw kbNotFound();
    // Defensive: the lookup is tenant scoped, a row of another tenant is never an answer.
    if (found.page.tenantId !== principal.tenantId) throw kbNotFound();
    return { ...found, capabilities };
  }
}
