import { lazyScreen } from '@v2/switch/lazyScreen'
import { registerV2Screen } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

export function v2Registrations() {
  registerV2Screen(ROUTE_IDS.dashboard, lazyScreen(() => import('./Dashboard'), { routeId: ROUTE_IDS.dashboard }))
  // Unknown routes: notFound has no COUPLED_ROUTE_IDS entry (only authCallback does), so it resolves on its own.
  registerV2Screen(ROUTE_IDS.notFound, lazyScreen(() => import('./NotFound'), { routeId: ROUTE_IDS.notFound }))
}
