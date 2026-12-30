import { lazyScreen } from '@v2/switch/lazyScreen'
import { registerV2Screen } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

/**
 * Projects area registration (ALY-72.12, AC-14, BR-07): every Projects route id becomes v2-ready at once.
 * The screens wrap themselves in `<RequirePermission>`; each one is a separate lazy chunk (NFR-01).
 */
export function v2Registrations(): void {
  registerV2Screen(ROUTE_IDS.projects, lazyScreen(() => import('./ProjectsList'), { routeId: ROUTE_IDS.projects }))
  registerV2Screen(ROUTE_IDS.project, lazyScreen(() => import('./ProjectGroup'), { routeId: ROUTE_IDS.project }))
  registerV2Screen(ROUTE_IDS.epic, lazyScreen(() => import('./EpicScreen'), { routeId: ROUTE_IDS.epic }))
  registerV2Screen(ROUTE_IDS.spec, lazyScreen(() => import('./SpecScreen'), { routeId: ROUTE_IDS.spec }))
  registerV2Screen(ROUTE_IDS.task, lazyScreen(() => import('./TaskScreen'), { routeId: ROUTE_IDS.task }))
  registerV2Screen(
    ROUTE_IDS.legacyRedirects,
    lazyScreen(() => import('./LegacyRedirects'), { routeId: ROUTE_IDS.legacyRedirects }),
  )
}
