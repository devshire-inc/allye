/**
 * Retired UI switch keys (ALY-78, BR-02, D-01, D-03). Until the cutover these held the "New UI (beta)"
 * opt-in and the per-route-group overrides of the browser profile; v2 is now the only UI, so the keys
 * are only cleared, once per page load. Their names stay a contract: never reuse them for anything else.
 */

/** Former "New UI (beta)" toggle (`"v1" | "v2"`). */
export const UI_VERSION_KEY = 'allye_ui_version'
/** Former per-route-group overrides (JSON object). */
export const UI_ROUTE_OVERRIDES_KEY = 'allye_ui_route_overrides'

/** Removes the retired keys; stale values have no effect and unavailable storage is ignored. */
export function clearRetiredSwitchKeys(): void {
  for (const key of [UI_VERSION_KEY, UI_ROUTE_OVERRIDES_KEY]) {
    try {
      window.localStorage.removeItem(key)
    } catch {
      // Storage unavailable: nothing to clear.
    }
  }
}
