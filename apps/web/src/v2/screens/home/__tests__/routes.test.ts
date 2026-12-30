// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import { ROUTE_IDS } from '@v2/switch/route-ids'
import * as routes from '../routes'

describe('home routes', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/home/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it('registers dashboard as v2-ready on a fresh boot with its own route id (AC-06)', () => {
    expect(isV2Ready(ROUTE_IDS.dashboard)).toBe(true)
    const screen = getV2Screen(ROUTE_IDS.dashboard)
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS.dashboard)
  })

  it('registers notFound as v2-ready with its own route id, without touching the coupled ids (AC-04)', () => {
    expect(isV2Ready(ROUTE_IDS.notFound)).toBe(true)
    expect(screenRouteIdTag(getV2Screen(ROUTE_IDS.notFound)!)).toBe(ROUTE_IDS.notFound)
    expect(isV2Ready(ROUTE_IDS.login)).toBe(false)
    expect(isV2Ready(ROUTE_IDS.authCallback)).toBe(false)
  })
})
