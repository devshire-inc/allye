// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { ROUTE_IDS, ROUTE_PATTERNS, routeIdForPathname } from '@v2/switch/route-ids'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import * as routes from '../routes'

describe('kb routes', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/kb/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it('registers kb as v2-ready on a fresh boot with its own route id (AC-12)', () => {
    expect(isV2Ready(ROUTE_IDS.kb)).toBe(true)
    const screen = getV2Screen(ROUTE_IDS.kb)
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS.kb)
  })

  it.each(ROUTE_PATTERNS.kb.map((pattern) => [pattern]))('%s resolves to the single v2-ready id (AC-12)', (pattern) => {
    const path = pattern.replace(/:spaceKey/, 'ALY').replace(/:slugAndShortId/, 'intro-abcdefghij')
    expect(routeIdForPathname(path)).toBe(ROUTE_IDS.kb)
    expect(isV2Ready(routeIdForPathname(path))).toBe(true)
  })
})
