// The Live view switch (ALY-267 D-21, AC-43). `tree` is the strip, card and flight log; `ship` replaces all of that with
// the Ship view. The dead `allye:live:view` key is never read.

export type LiveViewId = 'tree' | 'ship'

/** The URL override for the visit; it shares the query string with `?session=`. */
export const LIVE_VIEW_PARAM = 'view'

const STORAGE_KEY = 'allye_v2_live_view'

/** A view id, or null for anything else: the URL and the storage are untrusted. */
export function parseLiveView(value: string | null): LiveViewId | null {
  return value === 'tree' || value === 'ship' ? value : null
}

/** A present `?view=` decides alone, an unknown value giving the default of the layout (AC-43, D-04); without it the stored choice does. */
export function resolveLiveView(param: string | null, stored: LiveViewId | null, mobile: boolean): LiveViewId {
  const fallback = mobile ? 'ship' : 'tree'
  return param === null ? (stored ?? fallback) : (parseLiveView(param) ?? fallback)
}

export function readStoredLiveView(): LiveViewId | null {
  try {
    return parseLiveView(window.localStorage.getItem(STORAGE_KEY))
  } catch {
    return null
  }
}

/** Best effort: without storage the choice lasts as long as the screen. */
export function writeStoredLiveView(view: LiveViewId): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, view)
  } catch {
    // Blocked or full storage: nothing to tell the user, the switch itself already happened.
  }
}
