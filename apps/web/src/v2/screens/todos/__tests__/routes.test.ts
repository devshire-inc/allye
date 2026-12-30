// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getV2Screen, isV2Ready, v2RegistryInternals } from '@v2/switch/registry'
import { screenRouteIdTag } from '@v2/switch/screen-tag'
import { ROUTE_IDS } from '@v2/switch/route-ids'
import * as routes from '../routes'

describe('todos routes (AC-11, AC-17)', () => {
  beforeEach(() => {
    v2RegistryInternals.setAreaModules({ '../screens/todos/routes.ts': routes })
  })
  afterEach(() => v2RegistryInternals.reset())

  it('only exports v2Registrations', () => {
    expect(Object.keys(routes)).toEqual(['v2Registrations'])
  })

  it('registers todos as v2-ready, tagged with its own route id (AC-11)', () => {
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(true)
    const screen = getV2Screen(ROUTE_IDS.todos)
    expect(screen).toBeDefined()
    expect(screenRouteIdTag(screen!)).toBe(ROUTE_IDS.todos)
  })

  it('registers through lazyScreen with a dynamic import of TodosScreen (AC-17)', () => {
    const source = readFileSync(resolve(__dirname, '../routes.ts'), 'utf8')
    expect(source).toMatch(/lazyScreen\(\s*\(\)\s*=>\s*import\('\.\/TodosScreen'\)/)
    expect(source).not.toMatch(/^import[^'\n]*from '\.\/TodosScreen'/m)
  })
})
