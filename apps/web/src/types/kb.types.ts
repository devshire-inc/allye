/**
 * Knowledge base API types (ALY-42 contract, from `apps/api/src/modules/kb/kb.contract.ts`,
 * request/response shapes and error bodies only; the route table stays
 * server side). Keep in sync with `components/kb/__fixtures__/contract.json` (drift test).
 *
 * Gaps vs the product spec, handled client side: no `copied_from` on a page (optional below), user ids
 * only (names come from the members data), no anchors or highlight offsets in search hits.
 */

// ---------------------------------------------------------------------------------------------
// Shared vocabulary
// ---------------------------------------------------------------------------------------------

export type KbSpaceKind = "company" | "project" | "personal"
export type KbSourceName = "human" | "agent" | "migration"

/** The closed set of kb error codes; `kb.errors.ts` re-exports it (one declaration). */
export const KB_ERROR_CODES = [
  "KB_FORBIDDEN",
  "KB_NOT_FOUND",
  "KB_BLOCK_CONFLICT",
  "KB_STALE_REVISION",
  "KB_LIMIT_EXCEEDED",
  "KB_INVALID_CONTENT",
] as const

export type KbErrorCode = (typeof KB_ERROR_CODES)[number]

export interface KbCapabilities {
  read: boolean
  write: boolean
  delete: boolean
}

/** AC-50: carried by page, tree node, backlink, version-list, trash-list and report-row responses. */
export interface KbPageIdentity {
  id: string
  /** 10 characters of the D-29 alphabet; immutable. */
  short_id: string
  /** `/kb/<space-key>/<slug>-<short_id>`; `~me` for the caller's personal space, `_company` for the company space. */
  url_path: string
  space_kind: KbSpaceKind
}

// ---------------------------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------------------------

export interface KbSpace {
  id: string
  space_kind: KbSpaceKind
  /** URL space key: the project key, `_company` or `~me`. */
  key: string
  /** Project name for a project space; clients label the other kinds. */
  name: string | null
  project_id: string | null
  project_key: string | null
  archived: boolean
  capabilities: KbCapabilities
}

export interface KbSpaceList {
  items: KbSpace[]
}

export interface KbTreeNode extends KbPageIdentity {
  parent_id: string | null
  title: string
  position: string
  has_children: boolean
  version: number
  revision: number
  updated_at: string
}

export interface KbTree {
  /** `null` only for `~me` while the caller's personal space does not exist yet (AC-01: empty, never not found). */
  space_id: string | null
  parent_id: string | null
  /** Levels returned below the parent (1 to 8, default 8). */
  depth: number
  /** The caller's capabilities in the space, once for every node. */
  capabilities: KbCapabilities
  nodes: KbTreeNode[]
}

export interface KbPage extends KbPageIdentity {
  space_id: string
  parent_id: string | null
  title: string
  content_md: string
  /** sha256 of the normalized content (D-09, AC-60). */
  content_sha256: string
  position: string
  version: number
  revision: number
  /** `false` when resolved by a non-canonical URL: the client replaces it with `url_path` (AC-49). */
  canonical: boolean
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
  deleted_at: string | null
  capabilities: KbCapabilities
  /** Not served by the API yet (spec gap); the Info tab renders the row only when present. */
  copied_from?: { id: string; short_id: string; url_path?: string } | null
}

/** Mutations return this (D-04). */
export interface KbMutationResult {
  id: string
  revision: number
  version: number
  updated_at: string
}

/** Create, copy and capture also return the new page's addressing (AC-50). */
export interface KbCreateResult extends KbMutationResult, KbPageIdentity {}

/** A stale save whose changes touched different blocks than the changes since the base (AC-11). */
export interface KbMergeResult extends KbMutationResult {
  merged: true
}

export interface KbRestoreVersionResult extends KbMutationResult {
  /** `false` when the content already equalled the version and nothing was created (AC-09). */
  created: boolean
  restored_from: number
}

export interface KbRestoreTrashResult extends KbMutationResult {
  restored_count: number
  delete_batch_id: string
}

export interface KbDeleteResult {
  id: string
  deleted_count: number
  delete_batch_id: string
}

export type KbConflictKind = "both_changed" | "deleted_vs_edited" | "both_inserted"

export interface KbBlockConflictItem {
  /** Index of the block in the base document (insert position for `both_inserted`). */
  base_index: number
  mine: string | null
  theirs: string | null
  kind: KbConflictKind
}

/** `details` of `KB_STALE_REVISION`: the current content and revision become the base of any resend. */
export interface KbStaleRevisionDetails {
  revision: number
  content_md: string
  content_sha256: string
}

/** `details` of `KB_BLOCK_CONFLICT` (AC-12): nothing was saved. */
export interface KbConflictBody extends KbStaleRevisionDetails {
  conflicts: KbBlockConflictItem[]
}

export type KbDiffItemType = "unchanged" | "added" | "removed" | "changed"

/**
 * One entry of a block diff (AC-09). Blocks are the top-level Markdown blocks of the content guard's
 * parser (blank-line `space` blocks are not content and are left out); `from_index` / `to_index`
 * are zero-based positions among the CONTENT blocks of the `from` and `to` version
 * (`null` on the side where the block does not exist). `text` is the block of the `to` version for
 * `added` and `changed`, the block of the `from` version for `removed`, and `null` for `unchanged`
 * `from_text` is the replaced block of the `from` version for `changed` only (else `null`).
 */
export interface KbDiffItem {
  type: KbDiffItemType
  from_index: number | null
  to_index: number | null
  text: string | null
  from_text: string | null
}

export interface KbDiff extends KbPageIdentity {
  from_version: number
  to_version: number
  items: KbDiffItem[]
}

export interface KbOutlineHeading {
  /** Plain-text heading path, inline markup removed (D-05). */
  path: string[]
  level: number
  /** Zero-based index among identical paths. */
  index: number
}

export interface KbOutline extends KbPageIdentity {
  revision: number
  headings: KbOutlineHeading[]
}

export interface KbSection extends KbPageIdentity {
  revision: number
  path: string[]
  index: number
  level: number
  /** The heading line(s) and the body, up to the next heading of the same or a higher level. */
  text: string
  /** sha256 of the section text; required back by a replace (D-09). */
  section_sha256: string
}

export interface KbBacklink extends KbPageIdentity {
  title: string
  /** At most 160 characters around the link (AC-29). */
  snippet: string
}

export interface KbBacklinkList {
  page_id: string
  /** Pages that link to this page, newest edit first, already filtered by the viewer's read. */
  items: KbBacklink[]
  /** Pass as `cursor` to read the next page; `null` at the end. */
  next_cursor: string | null
}

export interface KbLinkListQuery {
  /** 1 to 50, default 25. */
  limit?: number
  /** `next_cursor` of the previous page. */
  cursor?: string
}

/** Retrieval mode of a search hit; the hybrid spec adds its own names. */
export type KbSearchMode = "fts"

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
  q: string
  /** Space UUID, `_company`, a project key or `~me`. */
  space?: string
  space_kind?: KbSpaceKind
  /** Project key or project UUID; resolved to its space. */
  project?: string
  /** Page UUID or short id: the page and its live descendants. */
  under_page?: string
  include_personal?: boolean
  /** 1 to 20, default 10. */
  limit?: number
  /** The selected team (ALY-156 AC-06); company and personal notes are not team data and still match (BR-02). */
  team_id?: string
}

/** One matching chunk. Title and `stale` come from the live page row (`stale`: the page changed after the chunk was indexed). */
export interface KbSearchHit extends KbPageIdentity {
  /** URL space key: the project key, `_company` or `~me`. */
  space_key: string
  title: string
  stale: boolean
  /** `space > ancestors > page > headings`, as indexed. */
  breadcrumb: string
  heading_path: string[]
  /** Start of the matching chunk, at most 300 characters. */
  snippet: string
  /** Relative score of this hit within the response; higher is better. */
  rank: number
  mode: KbSearchMode
}

export interface KbSearchResult {
  items: KbSearchHit[]
}

/** Spec side of the links: pages that mention the spec, filtered by the viewer's read (AC-29). */
export interface KbSpecPage extends KbPageIdentity {
  title: string
  updated_at: string
}

export interface KbSpecPageList {
  spec_id: string
  items: KbSpecPage[]
  /** Pass as `cursor` to read the next page; `null` at the end. */
  next_cursor: string | null
}

/**
 * One version of the history list. `title` is part of the list on purpose (history UIs label rows
 * with it; a redacted title is already redacted in the row); the CONTENT is never listed.
 */
export interface KbVersionListItem {
  version: number
  /** Title of that version (redacted when `redacted_at` is set). Never the content. */
  title: string
  actor_id: string
  source: KbSourceName
  actor_client: string | null
  mission_ref: string | null
  started_at: string
  last_save_at: string
  closed_at: string | null
  restored_from: number | null
  redacted_at: string | null
}

export interface KbVersionList extends KbPageIdentity {
  /** Newest first. */
  items: KbVersionListItem[]
  /** Pass as `cursor` to read the next (older) page; `null` at the end. */
  next_cursor: string | null
}

export interface KbVersion extends KbPageIdentity {
  version: number
  title: string
  content_md: string
  actor_id: string
  source: KbSourceName
  actor_client: string | null
  mission_ref: string | null
  started_at: string
  last_save_at: string
  closed_at: string | null
  restored_from: number | null
  redacted_at: string | null
}

export interface KbTrashItem extends KbPageIdentity {
  title: string
  parent_id: string | null
  deleted_at: string
  deleted_by: string
  delete_batch_id: string
}

export interface KbTrashList {
  space_id: string
  items: KbTrashItem[]
}

/** Body of `POST /api/kb/pages/:page/purge`: the batch id listed by the trash. */
export interface KbPurgeRequest {
  delete_batch_id: string
}

/** One purge call deletes a slice of the batch; `remaining` says to call again. */
export interface KbPurgeResult {
  id: string
  delete_batch_id: string
  purged_count: number
  remaining: boolean
}

/** Query of the space activity route (1 to 50, default 20). */
export interface KbSpaceActivityQuery {
  limit?: number
}

export interface KbSpaceActivityItem extends KbPageIdentity {
  title: string
  updated_at: string
  actor_id: string
  source: KbSourceName
  actor_client: string | null
  mission_ref: string | null
}

export interface KbSpaceActivity {
  space_id: string
  agent_updates_24h: number
  items: KbSpaceActivityItem[]
}

export interface KbRedactionResult {
  versions_changed: number
  page_changed: boolean
  /** Ids (never content) of readable pages whose `copied_from` chain starts at this page (AC-25). */
  copies: Array<{ id: string; short_id: string }>
}

export interface KbSessionCloseResult {
  id: string
  /** `false` when no open session of the caller existed (idempotent). */
  closed: boolean
  version: number
}

export interface KbPresenceEditor {
  user_id: string
  last_seen_at: string
}

export interface KbPresence {
  page_id: string
  /** The other editors only; presence is advisory and never blocks a save (AC-17). */
  editors: KbPresenceEditor[]
  ttl_seconds: number
}

export interface KbUsageSpace {
  space_id: string
  space_kind: KbSpaceKind
  key: string
  /**
   * Set for personal spaces: the member. Never a title or content (AC-61). `orphaned` is permanent
   * for application code (BR-15, D-127): a departed or deactivated member's personal space is closed
   * to everyone, the returning member included; the API never clears it.
   */
  owner_user_id: string | null
  orphaned: boolean
  /** Live pages. */
  page_count: number
  /** SUM(size_bytes) of ready and pending attachments (D-126). */
  attachment_bytes: number
  /** Ready and pending attachments. */
  attachment_count: number
  /** Pages in the trash. */
  trashed_page_count: number
}

export interface KbUsage {
  spaces: KbUsageSpace[]
  total_pages: number
  total_attachment_bytes: number
}

export interface KbUploadUrl {
  attachment_id: string
  upload_url: string
  /** Single-use staging token; expires at `expires_at`. */
  token: string
  expires_at: string
}

export interface KbAttachment {
  id: string
  page_id: string
  status: "pending" | "ready"
  mime_type: string
  size_bytes: number
  width: number | null
  height: number | null
  sha256: string | null
}

export interface KbSignedUrl {
  id: string
  /** Signed URL of at most 60 seconds (AC-32). */
  url: string
  expires_at: string
}

export interface KbSignedUrlBatch {
  items: KbSignedUrl[]
}

export interface KbAttachmentDeleteResult {
  id: string
}

/** Row of the legacy-migration report (owned by the migration spec; shape fixed here for AC-50). */
export interface KbReportRow extends KbPageIdentity {
  legacy_id: string
  status: "pending" | "approved" | "skipped" | "migrated" | "failed"
  confidence: "high" | "medium" | "none"
  reason: string | null
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

export interface KbTreeQuery {
  /** Page (UUID or short id) whose descendants are listed; omitted lists from the space root. */
  parent?: string
  /** 1 to 8, default 8 (the whole tree of a space in one query). */
  depth?: number
}

export interface KbResolveQuery {
  /** `/kb/<space-key>/<slug>-<short_id>` or `/kb/<space-key>/<short_id>`; only the short id is used. */
  path: string
}

export interface KbCreatePageRequest {
  /** Space UUID, project key, `_company` or `~me`. */
  space: string
  parent?: string | null
  title: string
  content_md?: string
  before?: string
  after?: string
  /** Agent channel only; validated audit information (D-21). */
  mission_ref?: string
}

export interface KbSavePageRequest {
  title?: string
  /** The title the caller loaded; a stale save applies `title` only against it (the current title is kept otherwise). */
  base_title?: string
  content_md?: string
  base_revision: number
  base_md?: string
  /** Required for an agent-source whole-page write (D-09, AC-60). */
  base_content_sha256?: string
  mission_ref?: string
}

export interface KbMovePageRequest {
  /** New parent (UUID or short id); `null` moves to the space root. */
  parent: string | null
  before?: string
  after?: string
  mission_ref?: string
}

export interface KbCopyPageRequest {
  /** Target space UUID or `~me`. */
  space: string
  parent?: string | null
}

export interface KbCaptureRequest {
  title?: string
  content_md: string
}

export interface KbSectionQuery {
  /** Repeated query parameter: one entry per heading level. */
  path: string[]
  index?: number
}

export type KbSectionMode = "replace" | "append" | "prepend"

export interface KbWriteSectionRequest {
  path: string[]
  index?: number
  mode: KbSectionMode
  /**
   * The BODY of the section: everything after its heading line, which is never changed. A body with
   * a heading of the section's level or higher is `section.body_heading_level`. Replace needs
   * `base_section_sha256` for every source; a stale `base_revision` is never merged (AC-21).
   */
  text: string
  base_revision: number
  /** Required for `replace` (D-09). */
  base_section_sha256?: string
  mission_ref?: string
}

export interface KbDiffQuery {
  /** Version numbers of the same page (plain strings on the wire; malformed is `KB_NOT_FOUND`). */
  from: number
  to: number
}

/** Optional body of `restoreVersion`; the text comes from the server-held version, so no content hash is needed. */
export interface KbRestoreVersionRequest {
  /** The revision the caller saw; a mismatch answers `KB_STALE_REVISION`. Omitted: no check. */
  base_revision?: number
}

export interface KbVersionListQuery {
  /** 1 to 100, default 50. */
  limit?: number
  /** `next_cursor` of the previous page. */
  cursor?: string
}

export interface KbRedactRequest {
  /** 8 to 1,000 characters; never logged or echoed. */
  text: string
}

export interface KbUploadUrlRequest {
  filename: string
  mime_type: string
  size_bytes: number
}

export interface KbSignBatchRequest {
  /** At most 50 attachment ids of the one page (AC-55). */
  attachment_ids: string[]
}

// ---------------------------------------------------------------------------------------------
// Error bodies (body of the response under `error.message`)
// ---------------------------------------------------------------------------------------------

export interface KbErrorBodyOf<C extends KbErrorCode, D = undefined> {
  code: C
  /** Actionable, fixed text; never echoes content (AC-35). */
  message: string
  details?: D
}

export type KbForbiddenBody = KbErrorBodyOf<"KB_FORBIDDEN">
/** Identical for every cause (AC-02, AC-52): no id, no hint. */
export type KbNotFoundBody = KbErrorBodyOf<"KB_NOT_FOUND">
export type KbStaleRevisionBody = KbErrorBodyOf<"KB_STALE_REVISION", KbStaleRevisionDetails>
export type KbBlockConflictBody = KbErrorBodyOf<"KB_BLOCK_CONFLICT", KbConflictBody>
export type KbLimitExceededBody = KbErrorBodyOf<"KB_LIMIT_EXCEEDED", { limit: string; rule?: string }>
export type KbInvalidContentBody = KbErrorBodyOf<"KB_INVALID_CONTENT", { rule: string }>

export interface KbErrorBodies {
  KB_FORBIDDEN: KbForbiddenBody
  KB_NOT_FOUND: KbNotFoundBody
  KB_BLOCK_CONFLICT: KbBlockConflictBody
  KB_STALE_REVISION: KbStaleRevisionBody
  KB_LIMIT_EXCEEDED: KbLimitExceededBody
  KB_INVALID_CONTENT: KbInvalidContentBody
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
] as const
export type KbLimitName = (typeof KB_LIMIT_NAME_LIST)[number]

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
] as const
export type KbRuleName = (typeof KB_RULE_NAME_LIST)[number]

// ---------------------------------------------------------------------------------------------
// Client-side shapes (not part of the API contract)
// ---------------------------------------------------------------------------------------------

/** Typed error raised by `kbService` for every non-2xx answer. `code` is the closed KB code, or `null` when the body had none. */
export interface KbApiErrorShape {
  code: KbErrorCode | null
  status: number
  message: string
  details?: unknown
}

/** Outcome of a page save, discriminated so the editor never inspects raw error bodies. */
export type KbSaveOutcome =
  | { kind: 'saved'; result: KbMutationResult }
  | { kind: 'merged'; result: KbMergeResult }
  | { kind: 'conflict'; conflict: KbConflictBody }
  | { kind: 'stale'; stale: KbStaleRevisionDetails }

/** Query of the search route; `include_personal` is sent as `true`/`false`. */
export type KbSearchParams = KbSearchQuery

export interface KbAttachmentUploadInput extends KbUploadUrlRequest {
  /** Bytes PUT to `upload_url`. */
  body: Blob | ArrayBuffer
}
