import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { v2RegistryInternals } from '@v2/switch/registry'
import { UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY, clearRetiredSwitchKeys } from '@v2/switch/store'

beforeEach(() => {
  localStorage.clear()
  v2RegistryInternals.reset()
})

afterEach(() => vi.restoreAllMocks())

describe('retired switch keys (ALY-78)', () => {
  it('keeps the contract key names', () => {
    expect(UI_VERSION_KEY).toBe('allye_ui_version')
    expect(UI_ROUTE_OVERRIDES_KEY).toBe('allye_ui_route_overrides')
  })

  it('clearRetiredSwitchKeys removes both keys and leaves every other key untouched', () => {
    localStorage.setItem(UI_VERSION_KEY, 'v1')
    localStorage.setItem(UI_ROUTE_OVERRIDES_KEY, JSON.stringify({ memories: 'v1' }))
    localStorage.setItem('allye-ui-theme', 'dark')
    localStorage.setItem('allye_current_team_id', 'team-1')
    localStorage.setItem('access_token', 'token')

    clearRetiredSwitchKeys()

    expect(localStorage.getItem(UI_VERSION_KEY)).toBeNull()
    expect(localStorage.getItem(UI_ROUTE_OVERRIDES_KEY)).toBeNull()
    expect(localStorage.getItem('allye-ui-theme')).toBe('dark')
    expect(localStorage.getItem('allye_current_team_id')).toBe('team-1')
    expect(localStorage.getItem('access_token')).toBe('token')
  })

  it('is a no-op when the keys are absent', () => {
    expect(() => clearRetiredSwitchKeys()).not.toThrow()
    expect(localStorage.length).toBe(0)
  })

  it('does not throw when localStorage.removeItem throws (quota or disabled storage)', () => {
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    expect(() => clearRetiredSwitchKeys()).not.toThrow()
  })

  it('does not throw when reading window.localStorage throws', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage') as PropertyDescriptor
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('storage disabled', 'SecurityError')
      },
    })
    try {
      expect(() => clearRetiredSwitchKeys()).not.toThrow()
    } finally {
      Object.defineProperty(window, 'localStorage', original)
    }
  })
})
