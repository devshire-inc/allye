import type { KbPrincipal } from "../policy/kb-policy.types.js";

/**
 * Resolved link targets of one document (ALY-42 AC-28, AC-53, D-17): page UUIDs and spec ids, never
 * titles, slugs, short ids or keys. Produced OUTSIDE the transaction by `KbLinkTargetsService`
 * (isolated extraction, resolution as the author) and carried into the save hook by the save event.
 */
export interface KbLinkTargets {
  /** kb_pages ids the author can read (live, readable space). */
  pageIds: readonly string[];
  /** specs ids the author can read. */
  specIds: readonly string[];
  /**
   * The author the targets were resolved for. The hook uses it INSIDE the transaction to decide which
   * existing rows may be removed: a row whose target the author cannot read (another team's spec, an
   * unreadable space, a trashed page) is neither created nor deleted by this author's save.
   */
  author: KbPrincipal;
}

/**
 * Link targets extracted for ONE exact text. A write whose final text differs (a restore that read a
 * redacted copy under the lock) must not use targets of another text: `applySave` compares and fails
 * the write with a retryable KB_STALE_REVISION.
 */
export interface KbLinkTargetsFor {
  forContentMd: string;
  targets: KbLinkTargets;
}
