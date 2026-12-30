import { describe, expect, it } from 'vitest'
import { isV2Ready } from '@v2/switch/registry'
import { ROUTE_IDS } from '@v2/switch/route-ids'

// Cutover readiness (ALY-78, AC-01, BR-01, D-02): every route id, Todos included, has a registered v2
// screen discovered from the real `screens/*/routes.ts` files. Adding an id without its screen fails here.
describe('v2 cutover readiness', () => {
  it('has a registered v2 screen for every ROUTE_IDS entry', () => {
    const missing = Object.values(ROUTE_IDS).filter((id) => !isV2Ready(id))
    expect(missing).toEqual([])
  })

  it('covers the Todos screen', () => {
    expect(isV2Ready(ROUTE_IDS.todos)).toBe(true)
  })
})
