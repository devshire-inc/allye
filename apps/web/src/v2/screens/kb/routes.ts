import { lazyScreen } from '@v2/switch/lazyScreen'
import { registerV2Screen } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

/**
 * KB area registration (ALY-73.11): one id, `kb`, replaces the whole v1 group (the five KB routes).
 * No `RequirePermission`: KB access comes from the server capabilities only (BR-04).
 */
export function v2Registrations(): void {
  registerV2Screen(ROUTE_IDS.kb, lazyScreen(() => import('./KbScreen'), { routeId: ROUTE_IDS.kb }))
}
