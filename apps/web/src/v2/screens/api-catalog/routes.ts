import { lazyScreen } from '@v2/switch/lazyScreen'
import { registerV2Screen } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

export function v2Registrations() {
  registerV2Screen(ROUTE_IDS.apiCatalog, lazyScreen(() => import('./ApiCatalogScreen'), { routeId: ROUTE_IDS.apiCatalog }))
  registerV2Screen(ROUTE_IDS.apiCatalogManage, lazyScreen(() => import('./ApiCatalogManageScreen'), { routeId: ROUTE_IDS.apiCatalogManage }))
  registerV2Screen(ROUTE_IDS.apiCatalogView, lazyScreen(() => import('./ApiCatalogViewScreen'), { routeId: ROUTE_IDS.apiCatalogView }))
  registerV2Screen(ROUTE_IDS.apiCatalogEdit, lazyScreen(() => import('./ApiCatalogEditScreen'), { routeId: ROUTE_IDS.apiCatalogEdit }))
}
