// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import { ROUTE_IDS, ROUTE_PATTERNS } from '@v2/switch/route-ids'
import * as routes from '../routes'

describe('my-work routes', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/my-work/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it('registers myWork as v2-ready on a fresh boot with its own route id (AC-06)', () => {
    expect(isV2Ready(ROUTE_IDS.myWork)).toBe(true)
    const screen = getV2Screen(ROUTE_IDS.myWork)
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS.myWork)
  })

  it('keeps the persisted myWork id and its /my-work pattern (ALY-185 AC-01)', () => {
    expect(ROUTE_IDS.myWork).toBe('myWork')
    expect(ROUTE_PATTERNS.myWork).toEqual(['/my-work'])
  })
})
