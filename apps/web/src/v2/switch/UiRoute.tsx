import { getV2Screen } from '@v2/switch/registry'
import type { RouteId } from '@v2/switch/route-ids'
import { ChunkErrorState } from '@v2/switch/ChunkErrorState'
import { useV2Root } from '@v2/switch/v2-root'

interface UiRouteProps {
  /** Route id (or route group id) that owns this route in ROUTE_IDS; route-ids.test.ts checks it. */
  id: RouteId
}

/**
 * Element of one App.tsx route: renders the registered v2 screen of `id`. It decides by its static
 * `id` only (never an authorization input: guards stay around it). On the parent of an `Outlet`
 * group (BR-10) the v2 screen replaces the whole group, tabs included, so a group screen owns its
 * tabs and does not render the router `Outlet`. While the screen is mounted, <html> carries `ay-v2`
 * (16px root, ALY-70.10), also on routes outside VersionedLayout (auth). A route without a
 * registered screen can only happen when the registration pass failed in production (registry.ts):
 * it shows the reload state instead of a blank page.
 */
export function UiRoute({ id }: UiRouteProps) {
  const Screen = getV2Screen(id)
  useV2Root(true)
  return Screen ? <Screen /> : <ChunkErrorState />
}
