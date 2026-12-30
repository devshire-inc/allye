/**
 * Knowledge base contract (ALY-42 D-04, D-06, AC-41, AC-50). NO Nest imports: this file is copied,
 * with `contract.json`, `markdown-corpus.json` and `manifest.json`, by the consumers (web app, MCP).
 *
 * It holds (1) the shared response and request shapes, (2) the typed error bodies and (3) the route
 * table with the `delegated` flag that feeds the MCP delegation allowlist (AC-36). Each later spec
 * (ALY-43 search, the vector search spec, the migration spec) adds its own rows and examples.
 *
 * Paths are relative to the controller path `kb` (global prefix `/api`). Parameters keep the exact
 * names the controllers use. Every page parameter accepts the page UUID or its short id (AC-48);
 * every other id is a UUID. Authorization order on every route: resolve, canRead (`KB_NOT_FOUND`),
 * canWrite/canDelete (`KB_FORBIDDEN`), validate (D-04).
 *
 * Notes for consumers and for the delegation allowlist (ALY-42.19):
 *  - `delegated` marks the routes behind the ALY-45 `kb` actions; `kb.delegation.ts` generates the
 *    delegation allowlist rows from it (ALY-42.19). Everything else answers `MCP_FORBIDDEN`.
 *  - The source is derived from the authenticated channel only (only the MCP delegation
 *    is `agent`).
 *  - `GET /kb/spaces` performs idempotent ensure INSERTs (company space, missing project spaces) on a
 *    read path (AC-01).
 *  - Request logs of /kb routes keep id-shaped route params only (UUID, short id, small integers,
 *    `~me`) and never the query string or the body.
 *  - `KbDeleteResult` deliberately does not follow the `{id, revision, version, updated_at}` mutation
 *    shape: a delete soft-deletes a whole subtree and produces no revision or version, so it returns
 *    the batch result (`deleted_count`, `delete_batch_id`) that restore needs.
 *  - Route order matters: a static route must precede a parameter route it would shadow
 *    (`pages/resolve` before `pages/:page`); a contract test enforces it.
 */

// ---------------------------------------------------------------------------------------------
// Shared vocabulary
// ---------------------------------------------------------------------------------------------

export type KbSpaceKind = "company" | "project" | "personal";
export type KbSourceName = "human" | "agent" | "migration";

/** The closed set of kb error codes; `kb.errors.ts` re-exports it (one declaration). */
export const KB_ERROR_CODES = [
  "KB_FORBIDDEN",
  "KB_NOT_FOUND",
  "KB_BLOCK_CONFLICT",
  "KB_STALE_REVISION",
  "KB_LIMIT_EXCEEDED",
  "KB_INVALID_CONTENT",
] as const;

export type KbErrorCode = (typeof KB_ERROR_CODES)[number];

export interface KbCapabilities {
  read: boolean;
  write: boolean;
  delete: boolean;
}

/** AC-50: carried by page, tree node, backlink, version-list, trash-list and report-row responses. */
export interface KbPageIdentity {
  id: string;
  /** 10 characters of the D-29 alphabet; immutable. */
  short_id: string;
  /** `/kb/<space-key>/<slug>-<short_id>`; `~me` for the caller's personal space, `_company` for the company space. */
  url_path: string;
  space_kind: KbSpaceKind;
}

// ---------------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------------

export interface KbSpace {
  id: string;
  space_kind: KbSpaceKind;
  /** URL space key: the project key, `_company` or `~me`. */
  key: string;
  /** Project name for a project space; clients label the other kinds. */
  name: string | null;
  project_id: string | null;
  project_key: string | null;
  archived: boolean;
  capabilities: KbCapabilities;
}

export interface KbSpaceList {
  items: KbSpace[];
}

export interface KbTreeNode extends KbPageIdentity {
  parent_id: string | null;
  title: string;
  position: string;
  has_children: boolean;
  version: number;
  revision: number;
  updated_at: string;
}

export interface KbTree {
  /** `null` only for `~me` while the caller's personal space does not exist yet (AC-01: empty, never not found). */
  space_id: string | null;
  parent_id: string | null;
  /** Levels returned below the parent (1 to 8, default 8). */
  depth: number;
  /** The caller's capabilities in the space, once for every node. */
  capabilities: KbCapabilities;
  nodes: KbTreeNode[];
}

export interface KbPage extends KbPageIdentity {
  space_id: string;
  parent_id: string | null;
  title: string;
  content_md: string;
  /** sha256 of the normalized content (D-09, AC-60). */
  content_sha256: string;
  position: string;
  version: number;
  revision: number;
  /** `false` when resolved by a non-canonical URL: the client replaces it with `url_path` (AC-49). */
  canonical: boolean;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  capabilities: KbCapabilities;
  /**
   * The page this one was copied from (ALY-54 AC-06, D-03). The key is ABSENT (never `null`) when the
   * page is not a copy, or when the caller cannot read the live source page (trashed, purged or in a
   * space the caller cannot read): the rule of the `copied_from` event (ALY-42 AC-58). No `id`.
   */
  copied_from?: KbCopiedFrom;
}

/** Addressing of the source page of a copy (`KbPage.copied_from`). */
export interface KbCopiedFrom {
  short_id: string;
  /** `/kb/<space-key>/<slug>-<short_id>` of the source, from the caller's point of view (`~me` for their own personal space). */
  url_path: string;
}

/** Mutations return this (D-04). */
export interface KbMutationResult {
  id: string;
  revision: number;
  version: number;
  updated_at: string;
}

/** Create, copy and capture also return the new page's addressing (AC-50). */
export interface KbCreateResult extends KbMutationResult, KbPageIdentity {}

/** A stale save whose changes touched different blocks than the changes since the base (AC-11). */
export interface KbMergeResult extends KbMutationResult {
  merged: true;
}

export interface KbRestoreVersionResult extends KbMutationResult {
  /** `false` when the content already equalled the version and nothing was created (AC-09). */
  created: boolean;
  restored_from: number;
}

export interface KbRestoreTrashResult extends KbMutationResult {
  restored_count: number;
  delete_batch_id: string;
}

export interface KbDeleteResult {
  id: string;
  deleted_count: number;
  delete_batch_id: string;
}

/**
 * `POST /api/kb/pages/:page/purge` (ALY-158): permanent deletion of a trashed delete-batch root and the
 * rows of ITS batch below it; it cannot be undone. Rows trashed earlier in another batch stay in the
 * trash as their own roots. A request purges at most four slices, deepest rows first and the root
 * last; `remaining: true` means rows of the batch are left and the same call continues.
 */
export interface KbPurgeResult {
  /** The batch root page. */
  id: string;
  /** Lowercased. */
  delete_batch_id: string;
  /** Rows deleted by this request. */
  purged_count: number;
  remaining: boolean;
}

export type KbConflictKind = "both_changed" | "deleted_vs_edited" | "both_inserted";

export interface KbBlockConflictItem {
  /** Index of the block in the base document (insert position for `both_inserted`). */
  base_index: number;
  mine: string | null;
  theirs: string | null;
  kind: KbConflictKind;
}

/** `details` of `KB_STALE_REVISION`: the current content and revision become the base of any resend. */
export interface KbStaleRevisionDetails {
  revision: number;
  content_md: string;
  content_sha256: string;
}

/** `details` of `KB_BLOCK_CONFLICT` (AC-12): nothing was saved. */
export interface KbConflictBody extends KbStaleRevisionDetails {
  conflicts: KbBlockConflictItem[];
}

export type KbDiffItemType = "unchanged" | "added" | "removed" | "changed";

/**
 * One entry of a block diff (AC-09). Blocks are the top-level Markdown blocks of the content guard's
 * parser (blank-line `space` blocks are not content and are left out); `from_index` / `to_index`
 * are zero-based positions among the CONTENT blocks of the `from` and `to` version
 * (`null` on the side where the block does not exist). `text` is the block of the `to` version for
 * `added` and `changed`, the block of the `from` version for `removed`, and `null` for `unchanged`;
 * `from_text` is the replaced block of the `from` version for `changed` only (else `null`).
 */
export interface KbDiffItem {
  type: KbDiffItemType;
  from_index: number | null;
  to_index: number | null;
  text: string | null;
  from_text: string | null;
}

export interface KbDiff extends KbPageIdentity {
  from_version: number;
  to_version: number;
  items: KbDiffItem[];
}

export interface KbOutlineHeading {
  /** Plain-text heading path, inline markup removed (D-05). */
  path: string[];
  level: number;
  /** Zero-based index among identical paths. */
  index: number;
}

export interface KbOutline extends KbPageIdentity {
  revision: number;
  headings: KbOutlineHeading[];
}

export interface KbSection extends KbPageIdentity {
  revision: number;
  path: string[];
  index: number;
  level: number;
  /** The heading line(s) and the body, up to the next heading of the same or a higher level. */
  text: string;
  /** sha256 of the section text; required back by a replace (D-09). */
  section_sha256: string;
}

export interface KbBacklink extends KbPageIdentity {
  title: string;
  /** At most 160 characters around the link (AC-29). */
  snippet: string;
}

export interface KbBacklinkList {
  page_id: string;
  /** Pages that link to this page, newest edit first, already filtered by the viewer's read. */
  items: KbBacklink[];
  /** Pass as `cursor` to read the next page; `null` at the end. */
  next_cursor: string | null;
}

export interface KbLinkListQuery {
  /** 1 to 50, default 25. */
  limit?: number;
  /** `next_cursor` of the previous page. */
  cursor?: string;
}

/**
 * Retrieval mode of a search hit (ALY-48): `hybrid` when the vector leg ran and its results were fused
 * with the full-text leg by Reciprocal Rank Fusion (`rank` is then the RRF score); `fts` otherwise
 * (embeddings off for the tenant or globally, the query embedding failed or came from another model).
 */
export type KbSearchMode = "fts" | "hybrid";

/**
 * `GET /api/kb/search` (ALY-43). Every value is a query string value. Scope filters narrow the
 * caller's readable spaces and never widen them: a space, project or page the caller cannot read is
 * `KB_NOT_FOUND`. The caller's own personal pages are returned only with `space_kind=personal`,
 * `space=~me` or `include_personal=true`; a scope that lands in the caller's own personal space by
 * another route (its UUID, `under_page` of one of its pages) resolves but returns no hit without one
 * of them. Personal results are opt-in. Hits can lag edits: snippet and breadcrumb are those of the
 * indexed chunk and `stale` says so.
 */
export interface KbSearchQuery {
  /** Free text, at most 500 characters; quotes, `or` and a leading `-` are search operators (never errors). */
  q: string;
  /** Space UUID, `_company`, a project key or `~me`. */
  space?: string;
  space_kind?: KbSpaceKind;
  /** Project key or project UUID; resolved to its space. */
  project?: string;
  /** Page UUID or short id: the page and its live descendants. */
  under_page?: string;
  include_personal?: boolean;
  /** 1 to 20, default 10. */
  limit?: number;
  /**
   * Team UUID (ALY-155): narrows the default readable-space resolution to that team's project spaces
   * (none for a team the caller is not a member of); company and personal spaces are unchanged and an
   * explicit `space`, `project` or `under_page` scope wins. Never defaulted from the active team.
   */
  team_id?: string;
}

/** One matching chunk. Title and `stale` come from the live page row (`stale`: the page changed after the chunk was indexed). */
export interface KbSearchHit extends KbPageIdentity {
  /** URL space key: the project key, `_company` or `~me`. */
  space_key: string;
  title: string;
  stale: boolean;
  /** `space > ancestors > page > headings`, as indexed. */
  breadcrumb: string;
  /**
   * Outline path of the section holding the chunk (the `path` of `GET /api/kb/pages/:page/outline`: plain
   * heading texts of H1-H3 sections; deeper headings stay inside their section), as indexed. `[]` for text
   * before the first heading. The breadcrumb keeps the heading text as written, so the two can differ.
   */
  heading_path: string[];
  /**
   * Zero-based occurrence index of `heading_path` among the headings of the page with an identical path:
   * the `index` the section routes accept (ALY-42 D-05), so `GET /api/kb/pages/:page/section` with `path`
   * and `index` reads the section that holds the hit without another request. Every heading counts (an
   * empty section too); the chunks of one section share it. 0 when `heading_path` is `[]`. As indexed,
   * like the snippet. `null` only for a chunk indexed before the field existed, until the sweeper
   * re-indexes its page (ALY-54 D-04 backfill).
   */
  heading_index: number | null;
  /** Start of the matching chunk, at most 300 characters. */
  snippet: string;
  /** Relative score of this hit within the response; higher is better. */
  rank: number;
  mode: KbSearchMode;
}

export interface KbSearchResult {
  items: KbSearchHit[];
}

/** Spec side of the links: pages that mention the spec, filtered by the viewer's read (AC-29). */
export interface KbSpecPage extends KbPageIdentity {
  title: string;
  updated_at: string;
  /**
   * At most 160 characters around the first textual `@KEY` occurrence of the spec in the page,
   * whitespace collapsed; the start of the page when there is none (ALY-54 AC-08, same semantics as
   * `KbBacklink.snippet`). Markdown is not parsed: an occurrence inside code (or next to an intraword
   * `_`) can come before the mention that created the link.
   */
  snippet: string;
}

export interface KbSpecPageList {
  spec_id: string;
  items: KbSpecPage[];
  /** Pass as `cursor` to read the next page; `null` at the end. */
  next_cursor: string | null;
}

/**
 * One version of the history list. `title` is part of the list on purpose (history UIs label rows
 * with it; a redacted title is already redacted in the row); the CONTENT is never listed.
 */
export interface KbVersionListItem {
  version: number;
  /** Title of that version (redacted when `redacted_at` is set). Never the content. */
  title: string;
  actor_id: string;
  source: KbSourceName;
  actor_client: string | null;
  mission_ref: string | null;
  started_at: string;
  last_save_at: string;
  closed_at: string | null;
  restored_from: number | null;
  redacted_at: string | null;
}

export interface KbVersionList extends KbPageIdentity {
  /** Newest first. */
  items: KbVersionListItem[];
  /** Pass as `cursor` to read the next (older) page; `null` at the end. */
  next_cursor: string | null;
}

export interface KbVersion extends KbPageIdentity {
  version: number;
  title: string;
  content_md: string;
  actor_id: string;
  source: KbSourceName;
  actor_client: string | null;
  mission_ref: string | null;
  started_at: string;
  last_save_at: string;
  closed_at: string | null;
  restored_from: number | null;
  redacted_at: string | null;
}

export interface KbTrashItem extends KbPageIdentity {
  title: string;
  parent_id: string | null;
  deleted_at: string;
  deleted_by: string;
  delete_batch_id: string;
}

export interface KbTrashList {
  space_id: string;
  items: KbTrashItem[];
}

/** A live page of the space with the authorship of its latest version; never the content. */
export interface KbSpaceActivityItem extends KbPageIdentity {
  /** Live title of the page. */
  title: string;
  updated_at: string;
  actor_id: string;
  source: KbSourceName;
  actor_client: string | null;
  mission_ref: string | null;
}

/** `GET /api/kb/spaces/:space/activity` (ALY-158): the most recently updated live pages of one space. */
export interface KbSpaceActivity {
  space_id: string;
  /** Live pages updated within the last 24 hours whose latest version is an agent version. */
  agent_updates_24h: number;
  /** Newest update first; no trashed page. */
  items: KbSpaceActivityItem[];
}

export interface KbRedactionResult {
  versions_changed: number;
  page_changed: boolean;
  /** Ids (never content) of readable pages whose `copied_from` chain starts at this page (AC-25). */
  copies: Array<{ id: string; short_id: string }>;
}

export interface KbSessionCloseResult {
  id: string;
  /** `false` when no open session of the caller existed (idempotent). */
  closed: boolean;
  version: number;
}

export interface KbPresenceEditor {
  user_id: string;
  last_seen_at: string;
}

export interface KbPresence {
  page_id: string;
  /** The other editors only; presence is advisory and never blocks a save (AC-17). */
  editors: KbPresenceEditor[];
  ttl_seconds: number;
}

export interface KbUsageSpace {
  space_id: string;
  space_kind: KbSpaceKind;
  key: string;
  /**
   * Set for personal spaces: the member. Never a title or content (AC-61). `orphaned` is permanent
   * for application code (BR-15, D-127): a departed or deactivated member's personal space is closed
   * to everyone, the returning member included; the API never clears it.
   */
  owner_user_id: string | null;
  orphaned: boolean;
  /** Live pages. */
  page_count: number;
  /** SUM(size_bytes) of ready and pending attachments (D-126). */
  attachment_bytes: number;
  /** Ready and pending attachments. */
  attachment_count: number;
  /** Pages in the trash. */
  trashed_page_count: number;
}

export interface KbUsage {
  spaces: KbUsageSpace[];
  total_pages: number;
  total_attachment_bytes: number;
}

/**
 * Tenant embeddings setting (ALY-48 AC-05, D-115): `true` when the tenant has no settings row. While
 * `false`, nothing of the tenant is sent to the embedding provider and its stored vectors are nulled.
 */
export interface KbEmbeddingsSetting {
  embeddings_enabled: boolean;
}

export interface KbEmbeddingsSettingRequest {
  enabled: boolean;
}

export interface KbUploadUrl {
  attachment_id: string;
  upload_url: string;
  /** Single-use staging token; expires at `expires_at`. */
  token: string;
  expires_at: string;
}

export interface KbAttachment {
  id: string;
  page_id: string;
  status: "pending" | "ready";
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sha256: string | null;
}

export interface KbSignedUrl {
  id: string;
  /** Signed URL of at most 60 seconds (AC-32). */
  url: string;
  expires_at: string;
}

export interface KbSignedUrlBatch {
  items: KbSignedUrl[];
}

export interface KbAttachmentDeleteResult {
  id: string;
}

/** Row of the legacy-migration report (owned by the migration spec; shape fixed here for AC-50). */
export interface KbReportRow extends KbPageIdentity {
  legacy_id: string;
  status: "pending" | "approved" | "skipped" | "migrated" | "failed";
  confidence: "high" | "medium" | "none";
  reason: string | null;
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

/**
 * `GET /api/kb/spaces` (ALY-155). Without `team_id` every readable space is listed. With it, project
 * spaces are only those of that team (none for a team the caller is not a member of, `projects:manage`
 * included, still 200); company and personal spaces are unchanged. A malformed or repeated `team_id`
 * is `KB_INVALID_CONTENT` (rule `spaces.invalid_input`). Never defaulted from the active team.
 */
export interface KbSpacesQuery {
  /** Team UUID. */
  team_id?: string;
}

export interface KbTreeQuery {
  /** Page (UUID or short id) whose descendants are listed; omitted lists from the space root. */
  parent?: string;
  /** 1 to 8, default 8 (the whole tree of a space in one query). */
  depth?: number;
}

export interface KbResolveQuery {
  /** `/kb/<space-key>/<slug>-<short_id>` or `/kb/<space-key>/<short_id>`; only the short id is used. */
  path: string;
}

export interface KbCreatePageRequest {
  /** Space UUID, project key, `_company` or `~me`. */
  space: string;
  parent?: string | null;
  title: string;
  content_md?: string;
  before?: string;
  after?: string;
  /** Agent channel only; validated audit information (D-21). */
  mission_ref?: string;
}

export interface KbSavePageRequest {
  title?: string;
  /** The title the caller loaded; a stale save applies `title` only against it (the current title is kept otherwise). */
  base_title?: string;
  content_md?: string;
  base_revision: number;
  base_md?: string;
  /** Required for an agent-source whole-page write (D-09, AC-60). */
  base_content_sha256?: string;
  mission_ref?: string;
}

export interface KbMovePageRequest {
  /** New parent (UUID or short id); `null` moves to the space root. */
  parent: string | null;
  before?: string;
  after?: string;
  mission_ref?: string;
}

export interface KbCopyPageRequest {
  /** Target space UUID or `~me`. */
  space: string;
  parent?: string | null;
}

export interface KbCaptureRequest {
  title?: string;
  content_md: string;
}

/**
 * Body of `purgePage` (ALY-158). A browser-session action: never delegated, and a personal access
 * token is `KB_FORBIDDEN` with its own message. Order: no write is `KB_NOT_FOUND` (a trashed page is
 * visible only to a writer), no delete is `KB_FORBIDDEN`, then a live page, a page that is not a batch
 * root or a batch mismatch is `KB_NOT_FOUND`. The 429 answers (`deletes_per_minute`, `concurrent_writes`,
 * `space_write_contention`) carry `Retry-After`.
 */
export interface KbPurgeRequest {
  /** UUID; must equal the page's current batch id (a stale trash list never purges a batch it did not show). */
  delete_batch_id: string;
}

export interface KbSpaceActivityQuery {
  /** 1 to 50, default 20 (a plain string on the wire; malformed is `KB_INVALID_CONTENT`, rule `spaces.invalid_input`). */
  limit?: string;
}

export interface KbSectionQuery {
  /** Repeated query parameter: one entry per heading level. */
  path: string[];
  index?: number;
}

export type KbSectionMode = "replace" | "append" | "prepend";

export interface KbWriteSectionRequest {
  path: string[];
  index?: number;
  mode: KbSectionMode;
  /**
   * The BODY of the section: everything after its heading line, which is never changed. A body with
   * a heading of the section's level or higher is `section.body_heading_level`. Replace needs
   * `base_section_sha256` for every source; a stale `base_revision` is never merged (AC-21).
   */
  text: string;
  base_revision: number;
  /** Required for `replace` (D-09). */
  base_section_sha256?: string;
  mission_ref?: string;
}

export interface KbDiffQuery {
  /** Version numbers of the same page (plain strings on the wire; malformed is `KB_NOT_FOUND`). */
  from: number;
  to: number;
}

/** Optional body of `restoreVersion`; the text comes from the server-held version, so no content hash is needed. */
export interface KbRestoreVersionRequest {
  /** The revision the caller saw; a mismatch answers `KB_STALE_REVISION`. Omitted: no check. */
  base_revision?: number;
}

export interface KbVersionListQuery {
  /** 1 to 100, default 50. */
  limit?: number;
  /** `next_cursor` of the previous page. */
  cursor?: string;
}

export interface KbRedactRequest {
  /** 8 to 1,000 characters; never logged or echoed. */
  text: string;
}

export interface KbUploadUrlRequest {
  filename: string;
  mime_type: string;
  size_bytes: number;
}

export interface KbSignBatchRequest {
  /** At most 50 attachment ids of the one page (AC-55). */
  attachment_ids: string[];
}

// ---------------------------------------------------------------------------------------------
// Error bodies (body of the response under `error.message`)
// ---------------------------------------------------------------------------------------------

export interface KbErrorBodyOf<C extends KbErrorCode, D = undefined> {
  code: C;
  /** Actionable, fixed text; never echoes content (AC-35). */
  message: string;
  details?: D;
}

export type KbForbiddenBody = KbErrorBodyOf<"KB_FORBIDDEN">;
/** Identical for every cause (AC-02, AC-52): no id, no hint. */
export type KbNotFoundBody = KbErrorBodyOf<"KB_NOT_FOUND">;
export type KbStaleRevisionBody = KbErrorBodyOf<"KB_STALE_REVISION", KbStaleRevisionDetails>;
export type KbBlockConflictBody = KbErrorBodyOf<"KB_BLOCK_CONFLICT", KbConflictBody>;
export type KbLimitExceededBody = KbErrorBodyOf<"KB_LIMIT_EXCEEDED", { limit: string; rule?: string }>;
export type KbInvalidContentBody = KbErrorBodyOf<"KB_INVALID_CONTENT", { rule: string }>;

export interface KbErrorBodies {
  KB_FORBIDDEN: KbForbiddenBody;
  KB_NOT_FOUND: KbNotFoundBody;
  KB_BLOCK_CONFLICT: KbBlockConflictBody;
  KB_STALE_REVISION: KbStaleRevisionBody;
  KB_LIMIT_EXCEEDED: KbLimitExceededBody;
  KB_INVALID_CONTENT: KbInvalidContentBody;
}

/**
 * Registry of the `details.limit` names of `KB_LIMIT_EXCEEDED` and the `details.rule` names the kb
 * services raise themselves (the content guard has its own list in content-guard/types.ts). A test
 * pins that every literal used by a kb service is listed here, so clients can rely on the set.
 */
export const KB_LIMIT_NAME_LIST = [
  "title_length",
  "content_size",
  "content_complexity",
  "content_validation_concurrency",
  "depth",
  "children_per_parent",
  "pages_per_space",
  "position_length",
  "space_write_contention",
  "concurrent_writes",
  "block_count",
  "base_md_size",
  "merge_budget",
  "outline_size",
  "tenant_attachment_storage",
  "personal_attachment_storage",
  "attachments_per_page",
  "attachment_size",
  "uploads_per_minute",
  "attachment_completes_in_flight",
  "pending_attachment_bytes",
  "attachment_sign_batch",
  "attachment_reads_per_minute",
  "saves_per_minute",
  "creates_per_minute",
  "moves_per_minute",
  "restores_per_minute",
  "deletes_per_minute",
  "merges_per_minute",
  "session_ops_per_minute",
  "versions_per_page_per_day",
  "version_bytes_per_day",
  "agent_creates_per_day",
  "agent_moves_per_day",
  "agent_pages_per_day",
  "searches_per_minute",
  "search_query_length",
  "search_limit",
  "search_readable_spaces",
] as const;
export type KbLimitName = (typeof KB_LIMIT_NAME_LIST)[number];

export const KB_RULE_NAME_LIST = [
  "page.position_before_and_after",
  "page.position_not_sibling",
  "page.parent_other_space",
  "page.parent_trashed",
  "page.invalid_parent",
  "page.parent_self",
  "page.parent_cycle",
  "page.move_depth",
  "content.unstorable_character",
  "title.unstorable_character",
  "page.trashed",
  "version.duplicate",
  "version.invalid_input",
  "version.redacted",
  "save.invalid_input",
  "save.base_content_sha256_required",
  "section.invalid_input",
  "section.not_found",
  "section.ambiguous",
  "section.base_section_sha256_required",
  "section.body_heading_level",
  "section.body_breaks_structure",
  "attachment.invalid_input",
  "attachment.type_not_allowed",
  "attachment.upload_invalid",
  "attachment.upload_expired",
  "attachment.not_uploaded",
  "attachment.size_mismatch",
  "attachment.type_mismatch",
  "attachment.markup_content",
  "attachment.text_encoding",
  "attachment.image_unreadable",
  "attachment.dimensions_exceeded",
  "attachment.copy_unavailable",
  "attachment.copy_unsupported_reference",
  "search.invalid_input",
  "spaces.invalid_input",
] as const;
export type KbRuleName = (typeof KB_RULE_NAME_LIST)[number];

// ---------------------------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------------------------

export type KbHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface KbRoute {
  readonly name: string;
  readonly method: KbHttpMethod;
  /** Under the `kb` controller path, no leading slash; query parameters are not part of it. */
  readonly path: string;
  /** Behind an ALY-45 `kb` MCP action (AC-36). Everything else answers `MCP_FORBIDDEN` on delegation. */
  readonly delegated: boolean;
  /** Name of the request type in this file (`null` when the route takes no body or query). */
  readonly requestType: string | null;
  readonly responseType: string;
  readonly errors: readonly KbErrorCode[];
}

function route(spec: KbRoute): KbRoute {
  return Object.freeze({ ...spec });
}

const READ_ERRORS = ["KB_NOT_FOUND"] as const satisfies readonly KbErrorCode[];
const WRITE_ERRORS = ["KB_NOT_FOUND", "KB_FORBIDDEN"] as const satisfies readonly KbErrorCode[];
const CONTENT_WRITE_ERRORS = [
  "KB_NOT_FOUND",
  "KB_FORBIDDEN",
  "KB_INVALID_CONTENT",
  "KB_LIMIT_EXCEEDED",
] as const satisfies readonly KbErrorCode[];
const REVISED_WRITE_ERRORS = [
  ...CONTENT_WRITE_ERRORS,
  "KB_STALE_REVISION",
  "KB_BLOCK_CONFLICT",
] as const satisfies readonly KbErrorCode[];

export const KB_ROUTES = {
  // spaces and tree
  listSpaces: route({
    name: "listSpaces", method: "GET", path: "spaces", delegated: true,
    requestType: "KbSpacesQuery", responseType: "KbSpaceList", errors: ["KB_INVALID_CONTENT"],
  }),
  tree: route({
    name: "tree", method: "GET", path: "spaces/:space/tree", delegated: true,
    requestType: "KbTreeQuery", responseType: "KbTree", errors: READ_ERRORS,
  }),
  // ALY-158: spends the searches budget, like search
  spaceActivity: route({
    name: "spaceActivity", method: "GET", path: "spaces/:space/activity", delegated: false,
    requestType: "KbSpaceActivityQuery", responseType: "KbSpaceActivity",
    errors: [...READ_ERRORS, "KB_INVALID_CONTENT", "KB_LIMIT_EXCEEDED"],
  }),
  // pages
  createPage: route({
    name: "createPage", method: "POST", path: "pages", delegated: true,
    requestType: "KbCreatePageRequest", responseType: "KbCreateResult", errors: CONTENT_WRITE_ERRORS,
  }),
  // static before parameter: `pages/resolve` must precede `pages/:page`
  resolvePage: route({
    name: "resolvePage", method: "GET", path: "pages/resolve", delegated: false,
    requestType: "KbResolveQuery", responseType: "KbPage", errors: READ_ERRORS,
  }),
  getPage: route({
    name: "getPage", method: "GET", path: "pages/:page", delegated: true,
    requestType: null, responseType: "KbPage", errors: READ_ERRORS,
  }),
  savePage: route({
    name: "savePage", method: "PUT", path: "pages/:page", delegated: true,
    requestType: "KbSavePageRequest", responseType: "KbMutationResult | KbMergeResult", errors: REVISED_WRITE_ERRORS,
  }),
  movePage: route({
    name: "movePage", method: "POST", path: "pages/:page/move", delegated: true,
    requestType: "KbMovePageRequest", responseType: "KbMutationResult", errors: CONTENT_WRITE_ERRORS,
  }),
  deletePage: route({
    name: "deletePage", method: "DELETE", path: "pages/:page", delegated: false,
    requestType: null, responseType: "KbDeleteResult", errors: WRITE_ERRORS,
  }),
  restorePage: route({
    name: "restorePage", method: "POST", path: "pages/:page/restore", delegated: false,
    requestType: null, responseType: "KbRestoreTrashResult", errors: [...WRITE_ERRORS, "KB_LIMIT_EXCEEDED"],
  }),
  listTrash: route({
    name: "listTrash", method: "GET", path: "spaces/:space/trash", delegated: false,
    requestType: null, responseType: "KbTrashList", errors: WRITE_ERRORS,
  }),
  // ALY-158: browser-session action (never delegated; a personal access token is KB_FORBIDDEN)
  purgePage: route({
    name: "purgePage", method: "POST", path: "pages/:page/purge", delegated: false,
    requestType: "KbPurgeRequest", responseType: "KbPurgeResult", errors: [...WRITE_ERRORS, "KB_LIMIT_EXCEEDED"],
  }),
  copyPage: route({
    name: "copyPage", method: "POST", path: "pages/:page/copy", delegated: false,
    requestType: "KbCopyPageRequest", responseType: "KbCreateResult", errors: CONTENT_WRITE_ERRORS,
  }),
  // personal space, usage
  capture: route({
    name: "capture", method: "POST", path: "personal/capture", delegated: false,
    requestType: "KbCaptureRequest", responseType: "KbCreateResult", errors: ["KB_NOT_FOUND", "KB_INVALID_CONTENT", "KB_LIMIT_EXCEEDED"],
  }),
  usage: route({
    name: "usage", method: "GET", path: "usage", delegated: false,
    requestType: null, responseType: "KbUsage", errors: ["KB_FORBIDDEN"],
  }),
  // tenant settings (ALY-48 AC-05, D-115): tenant administrators only, never delegated to the MCP.
  // A malformed body is the global VALIDATION_FAILED (400), not a kb code.
  embeddingsSetting: route({
    name: "embeddingsSetting", method: "GET", path: "settings/embeddings", delegated: false,
    requestType: null, responseType: "KbEmbeddingsSetting", errors: ["KB_FORBIDDEN"],
  }),
  updateEmbeddingsSetting: route({
    name: "updateEmbeddingsSetting", method: "PUT", path: "settings/embeddings", delegated: false,
    requestType: "KbEmbeddingsSettingRequest", responseType: "KbEmbeddingsSetting", errors: ["KB_FORBIDDEN"],
  }),
  // sessions and presence
  // closeSession needs READ only: the ownership of the open row (actor and channel) is the authorization (AC-04, AC-06).
  closeSession: route({
    name: "closeSession", method: "POST", path: "pages/:page/session/close", delegated: false,
    requestType: null, responseType: "KbSessionCloseResult", errors: [...READ_ERRORS, "KB_LIMIT_EXCEEDED"],
  }),
  presence: route({
    name: "presence", method: "POST", path: "pages/:page/presence", delegated: false,
    requestType: null, responseType: "KbPresence", errors: [...WRITE_ERRORS, "KB_LIMIT_EXCEEDED"],
  }),
  // versions
  listVersions: route({
    name: "listVersions", method: "GET", path: "pages/:page/versions", delegated: true,
    requestType: "KbVersionListQuery", responseType: "KbVersionList", errors: READ_ERRORS,
  }),
  getVersion: route({
    name: "getVersion", method: "GET", path: "pages/:page/versions/:version", delegated: true,
    requestType: null, responseType: "KbVersion", errors: READ_ERRORS,
  }),
  diffVersions: route({
    name: "diffVersions", method: "GET", path: "pages/:page/diff", delegated: false,
    requestType: "KbDiffQuery", responseType: "KbDiff", errors: READ_ERRORS,
  }),
  restoreVersion: route({
    name: "restoreVersion", method: "POST", path: "pages/:page/versions/:version/restore", delegated: true,
    requestType: "KbRestoreVersionRequest", responseType: "KbRestoreVersionResult", errors: CONTENT_WRITE_ERRORS,
  }),
  // redaction
  redact: route({
    name: "redact", method: "POST", path: "pages/:page/redact", delegated: false,
    requestType: "KbRedactRequest", responseType: "KbRedactionResult", errors: CONTENT_WRITE_ERRORS,
  }),
  // sections
  outline: route({
    name: "outline", method: "GET", path: "pages/:page/outline", delegated: true,
    requestType: null, responseType: "KbOutline", errors: READ_ERRORS,
  }),
  readSection: route({
    name: "readSection", method: "GET", path: "pages/:page/section", delegated: true,
    requestType: "KbSectionQuery", responseType: "KbSection", errors: [...READ_ERRORS, "KB_INVALID_CONTENT"],
  }),
  writeSection: route({
    name: "writeSection", method: "PUT", path: "pages/:page/section", delegated: true,
    requestType: "KbWriteSectionRequest", responseType: "KbMutationResult", errors: REVISED_WRITE_ERRORS,
  }),
  // links
  backlinks: route({
    name: "backlinks", method: "GET", path: "pages/:page/backlinks", delegated: true,
    requestType: "KbLinkListQuery", responseType: "KbBacklinkList", errors: READ_ERRORS,
  }),
  specPages: route({
    name: "specPages", method: "GET", path: "specs/:spec/pages", delegated: true,
    requestType: "KbLinkListQuery", responseType: "KbSpecPageList", errors: READ_ERRORS,
  }),
  // search
  search: route({
    name: "search", method: "GET", path: "search", delegated: true,
    requestType: "KbSearchQuery", responseType: "KbSearchResult",
    errors: [...READ_ERRORS, "KB_INVALID_CONTENT", "KB_LIMIT_EXCEEDED"],
  }),
  // attachments
  uploadUrl: route({
    name: "uploadUrl", method: "POST", path: "pages/:page/attachments/upload-url", delegated: false,
    requestType: "KbUploadUrlRequest", responseType: "KbUploadUrl", errors: CONTENT_WRITE_ERRORS,
  }),
  completeUpload: route({
    name: "completeUpload", method: "POST", path: "attachments/:attachment/complete", delegated: false,
    requestType: null, responseType: "KbAttachment", errors: ["KB_NOT_FOUND", "KB_FORBIDDEN", "KB_INVALID_CONTENT", "KB_LIMIT_EXCEEDED"],
  }),
  attachmentUrl: route({
    name: "attachmentUrl", method: "GET", path: "attachments/:attachment/url", delegated: false,
    requestType: null, responseType: "KbSignedUrl", errors: READ_ERRORS,
  }),
  signAttachments: route({
    name: "signAttachments", method: "POST", path: "pages/:page/attachments/sign", delegated: false,
    requestType: "KbSignBatchRequest", responseType: "KbSignedUrlBatch", errors: [...READ_ERRORS, "KB_LIMIT_EXCEEDED"],
  }),
  deleteAttachment: route({
    name: "deleteAttachment", method: "DELETE", path: "attachments/:attachment", delegated: false,
    requestType: null, responseType: "KbAttachmentDeleteResult", errors: WRITE_ERRORS,
  }),
} as const;

export type KbRouteName = keyof typeof KB_ROUTES;

export const KB_ROUTE_LIST: readonly KbRoute[] = Object.values(KB_ROUTES);

/** Prefix of every route: global prefix plus the `kb` controller path. */
export const KB_API_PREFIX = "/api/kb";

/** Exact strings `METHOD /api/kb/<path>` of the delegated routes: the input of the allowlist generator (ALY-42.19). */
export function kbDelegatedRouteKeys(): string[] {
  return KB_ROUTE_LIST.filter((r) => r.delegated)
    .map((r) => `${r.method} ${KB_API_PREFIX}/${r.path}`)
    .sort();
}

/** Every route key, delegated or not (the route x role matrix must have a row for each). */
export function kbAllRouteKeys(): string[] {
  return KB_ROUTE_LIST.map((r) => `${r.method} ${KB_API_PREFIX}/${r.path}`).sort();
}
