// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import { ROUTE_IDS } from '@v2/switch/route-ids'
import * as routes from '../routes'

describe('memories routes', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/memories/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it('registers memories as v2-ready on a fresh boot with its own route id (AC-06)', () => {
    expect(isV2Ready(ROUTE_IDS.memories)).toBe(true)
    const screen = getV2Screen(ROUTE_IDS.memories)
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS.memories)
  })

  it('takes the route id only from ROUTE_IDS and keeps routeId equal to the registered id', () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../routes.ts'), 'utf8')
    expect(src).not.toMatch(/registerV2Screen\(\s*['"`]/)
    const calls = [...src.matchAll(/registerV2Screen\(ROUTE_IDS\.(\w+),[\s\S]*?routeId: ROUTE_IDS\.(\w+) \}/g)]
    expect(calls.map((c) => c[1])).toEqual(['memories'])
    for (const c of calls) expect(c[2]).toBe(c[1])
  })
})
