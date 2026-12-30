// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import { ROUTE_IDS } from '@v2/switch/route-ids'
import * as routes from '../routes'

describe('api-catalog routes', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/api-catalog/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it.each(['apiCatalog', 'apiCatalogManage', 'apiCatalogView', 'apiCatalogEdit'] as const)('registers %s as v2-ready on a fresh boot with its own route id (AC-06)', (id) => {
    expect(isV2Ready(ROUTE_IDS[id])).toBe(true)
    const screen = getV2Screen(ROUTE_IDS[id])
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS[id])
  })
})
