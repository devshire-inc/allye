import { lazyScreen } from '@v2/switch/lazyScreen'
import { registerV2Screen } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

export function v2Registrations() {
  registerV2Screen(ROUTE_IDS.myWork, lazyScreen(() => import('./MyWorkRedirect'), { routeId: ROUTE_IDS.myWork }))
}
