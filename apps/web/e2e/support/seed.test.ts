// Storage-key drift check: the init script that seeds stale switch keys must write the keys the app
// clears on load (src/v2/switch/store.ts). A rename there fails this test in CI.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import { seedRetiredSwitchKeys, UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY } from './seed.ts'

const STORE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'v2', 'switch', 'store.ts')

/** The app's store, imported by computed path (tsconfig.node.json, which typechecks e2e/, has no `@v2/*`). */
async function loadStore(): Promise<Record<string, unknown>> {
  const store: unknown = await import(STORE_FILE)
  if (typeof store !== 'object' || store === null) throw new Error('store.ts did not load')
  return Object.fromEntries(Object.entries(store))
}

describe('seedRetiredSwitchKeys', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('uses the storage keys the app clears', async () => {
    const store = await loadStore()

    expect(UI_VERSION_KEY).toBe(store.UI_VERSION_KEY)
    expect(UI_ROUTE_OVERRIDES_KEY).toBe(store.UI_ROUTE_OVERRIDES_KEY)
  })

  it('seeds both keys, and the app cleanup removes them and nothing else', async () => {
    const store = await loadStore()
    window.localStorage.setItem('allye-ui-theme', 'dark')

    seedRetiredSwitchKeys()
    expect(window.localStorage.getItem(UI_VERSION_KEY)).toBe('v1')
    expect(window.localStorage.getItem(UI_ROUTE_OVERRIDES_KEY)).not.toBeNull()

    const clear = store.clearRetiredSwitchKeys
    if (typeof clear !== 'function') throw new Error('store.ts API changed')
    clear()

    expect(window.localStorage.getItem(UI_VERSION_KEY)).toBeNull()
    expect(window.localStorage.getItem(UI_ROUTE_OVERRIDES_KEY)).toBeNull()
    expect(window.localStorage.getItem('allye-ui-theme')).toBe('dark')
  })
})
