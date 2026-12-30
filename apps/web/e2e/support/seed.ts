/**
 * Seeding of the retired UI switch keys (src/v2/switch/store.ts, ALY-78). v2 is the only UI, so the
 * app clears these keys on load; seeding stale values before the app loads makes every run prove the
 * cleanup (AC-02). Pure module (no Playwright import): seed.test.ts checks the keys against the store.
 */

/** Former "New UI (beta)" toggle key; a raw string (`v1` | `v2`), not JSON. */
export const UI_VERSION_KEY = 'allye_ui_version'
/** Former per-route-group overrides key (JSON object). */
export const UI_ROUTE_OVERRIDES_KEY = 'allye_ui_route_overrides'

/**
 * Init script (runs before any app script on every document): stores a stale classic-view choice.
 * Playwright serializes it into the page, so it cannot use the constants above: seed.test.ts runs it
 * to catch a drift.
 */
export function seedRetiredSwitchKeys(): void {
  try {
    window.localStorage.setItem('allye_ui_version', 'v1')
    window.localStorage.setItem('allye_ui_route_overrides', '{"kb":"v1"}')
  } catch {
    // about:blank and opaque origins have no localStorage.
  }
}
