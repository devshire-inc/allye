import { createContext, useContext } from 'react'

/**
 * The user's Detailed Live for the clarity layer (ALY-284 C-03), provided once by `LiveScreen`. Null means no provider,
 * so the layer is off: every test and replay without one keeps today's behaviour. A session's own `texts` is decided
 * in `gateTrail`.
 */
export const LiveClarityContext = createContext<boolean | null>(null)

export function useLiveClarity(): boolean | null {
  return useContext(LiveClarityContext)
}
