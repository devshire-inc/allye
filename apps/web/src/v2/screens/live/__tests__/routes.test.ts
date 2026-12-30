import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import { ROUTE_IDS, ROUTE_PATTERNS, routeIdForPathname } from '@v2/switch/route-ids'
import { routeDocumentTitle } from '@v2/shell/nav-map'
import * as routes from '../routes'

describe('live routes', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/live/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it('registers live as v2-ready with its own route id (BR-01)', () => {
    expect(isV2Ready(ROUTE_IDS.live)).toBe(true)
    const screen = getV2Screen(ROUTE_IDS.live)
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS.live)
  })

  it('maps /live to the live id with its path (BR-01)', () => {
    expect(ROUTE_IDS.live).toBe('live')
    expect(ROUTE_PATTERNS.live).toEqual(['/live'])
    expect(routeIdForPathname('/live')).toBe(ROUTE_IDS.live)
  })

  it('sets the document title "Live · Allye" (AC-01)', () => {
    expect(routeDocumentTitle(ROUTE_IDS.live)).toBe('Live · Allye')
  })
})
