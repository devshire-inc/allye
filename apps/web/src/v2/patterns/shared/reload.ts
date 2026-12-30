// Stale-chunk escalation of the lazy pattern chunks (ALY-70.5; moved here from document/DocumentBody, unchanged,
// OPT-01), used by shared/ChunkFailure.tsx. Internal to v2/patterns, not in the barrel. A failed import is retried once; when the re-import fails too, a deploy has most likely replaced the
// build (the old chunk URL is gone) and only a reload fetches the current chunks: the action becomes "Reload"
// (src/v2/switch/ChunkErrorState wording).

/** Failed loads after which the action is Reload instead of Retry (first failure: re-import). */
export const RELOAD_AFTER_FAILURES = 2;

/** Copy of the escalated action (ChunkErrorState precedent). */
export const RELOAD_LABEL = "Reload";

/**
 * Full page reload, after a blur of the focused element: a focused editor elsewhere on the page flushes its
 * pending (debounced) edit through its onChange on blur. Whatever the caller has not persisted yet is lost with
 * the page, as with any reload.
 */
export function reloadPage() {
  const active = document.activeElement;
  if (active instanceof HTMLElement) active.blur();
  window.location.reload();
}
