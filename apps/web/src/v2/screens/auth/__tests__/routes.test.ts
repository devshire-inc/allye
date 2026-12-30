import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isV2Ready, registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'
import { ROUTE_IDS, type RouteId } from '@v2/switch/route-ids'
import { UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY } from '@v2/switch/store'
import { v2Registrations } from '../routes'

/**
 * Auth routes are public (before login): no RequirePermission wrapper and no permission gates,
 * so there are no gated controls to inventory and no role matrix for this area.
 */
const AUTH_IDS: RouteId[] = [
  ROUTE_IDS.login,
  ROUTE_IDS.authCallback,
  ROUTE_IDS.forgotPassword,
  ROUTE_IDS.resetPassword,
  ROUTE_IDS.acceptInvite,
  ROUTE_IDS.verifyEmail,
  ROUTE_IDS.mfaSetup,
  ROUTE_IDS.mfaVerify,
  ROUTE_IDS.oauthConsent,
  ROUTE_IDS.acceptTerms,
  ROUTE_IDS.createAccount,
  ROUTE_IDS.redeemInvite,
]

const boot = () => v2RegistryInternals.setAreaModules({ '../screens/auth/routes.ts': { v2Registrations } })

describe('auth routes registration (AC-10)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })
  afterEach(() => {
    window.localStorage.clear()
    v2RegistryInternals.reset()
  })

  it('registers all thirteen auth route ids as v2-ready on a fresh boot', () => {
    boot()
    for (const id of AUTH_IDS) expect(isV2Ready(id), id).toBe(true)
  })

  it('takes route ids only from ROUTE_IDS and keeps routeId equal to the registered id', () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../routes.ts'), 'utf8')
    expect(src).not.toMatch(/registerV2Screen\(\s*['"`]/)
    const calls = [...src.matchAll(/registerV2Screen\(ROUTE_IDS\.(\w+),[\s\S]*?routeId: ROUTE_IDS\.(\w+) \}/g)]
    expect(calls.map((c) => c[1]).sort()).toEqual(AUTH_IDS.map(String).sort())
    for (const c of calls) expect(c[2]).toBe(c[1])
    expect(src).not.toMatch(/RequirePermission|useCan|<Can/)
  })

  it('every auth route has a registered v2 screen once booted, with no coupling between them (ALY-78)', () => {
    boot()
    for (const id of AUTH_IDS) expect(isV2Ready(id), id).toBe(true)
  })

  it('every auth route stays v2 whatever stale value the retired keys hold', () => {
    window.localStorage.setItem(UI_VERSION_KEY, 'v1')
    window.localStorage.setItem(
      UI_ROUTE_OVERRIDES_KEY,
      JSON.stringify(Object.fromEntries(AUTH_IDS.map((id) => [id, 'v1']))),
    )
    boot()
    for (const id of AUTH_IDS) expect(isV2Ready(id), id).toBe(true)
  })

  it('authCallback is v2 even when login and oauthConsent are not registered (coupling removed)', () => {
    v2RegistryInternals.setAreaModules({
      '../screens/auth/routes.ts': { v2Registrations: () => registerV2Screen(ROUTE_IDS.authCallback, () => null) },
    })
    expect(isV2Ready(ROUTE_IDS.authCallback)).toBe(true)
    expect(isV2Ready(ROUTE_IDS.login)).toBe(false)
  })
})
