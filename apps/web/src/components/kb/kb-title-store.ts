/**
 * Dependency-free per-page title state that outlives components. Kept apart from `kb-title-state`
 * (which needs the page session) so the auth context can clear it on logout without pulling the
 * editor into the main bundle.
 */
export interface PendingTitle {
  text: string
  /** Handed to the page session; kept until the server title echoes it. */
  delivered: boolean
}

export const pendingTitles = new Map<string, PendingTitle>()
export const moduleRetries = new Map<string, ReturnType<typeof setTimeout>>()

export interface PendingFocus {
  id: string
  expires: number
}
let pendingFocus: PendingFocus | null = null
export const getPendingFocus = (): PendingFocus | null => pendingFocus
export const setPendingFocus = (value: PendingFocus | null): void => {
  pendingFocus = value
}

/** Drops every pending rename, retry timer and focus request (logout, forced logout, tests). */
export function resetKbTitleState(): void {
  moduleRetries.forEach((timer) => clearTimeout(timer))
  moduleRetries.clear()
  pendingTitles.clear()
  pendingFocus = null
}
