// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  getCache,
  setCache,
  clearCache,
  clearAllCache,
  CACHE_TTL,
} from '../cache'

// ---------------------------------------------------------------------------
// Mock localStorage
// ---------------------------------------------------------------------------

const store = new Map<string, string>()

const mockLocalStorage = {
  getItem: vi.fn((key: string) => store.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => store.set(key, value)),
  removeItem: vi.fn((key: string) => store.delete(key)),
  get length() {
    return store.size
  },
  key: vi.fn((index: number) => [...store.keys()][index] ?? null),
  clear: vi.fn(() => store.clear()),
}

beforeEach(() => {
  store.clear()
  vi.clearAllMocks()
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLocalStorage,
    writable: true,
  })
})

// ---------------------------------------------------------------------------
// CACHE_TTL constant
// ---------------------------------------------------------------------------

describe('CACHE_TTL', () => {
  it('should have TTL values for known keys', () => {
    expect(CACHE_TTL.profile).toBeGreaterThan(0)
    expect(CACHE_TTL.teams).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// setCache / getCache
// ---------------------------------------------------------------------------

describe('setCache', () => {
  it('should store data with allye_ prefix', () => {
    setCache('profile', { name: 'Alice' })
    expect(mockLocalStorage.setItem).toHaveBeenCalledWith(
      'allye_profile',
      expect.any(String),
    )
    const stored = JSON.parse(store.get('allye_profile')!)
    expect(stored.data).toEqual({ name: 'Alice' })
    expect(stored.timestamp).toBeGreaterThan(0)
    expect(stored.version).toBeDefined()
  })
})

describe('getCache', () => {
  it('should return cached data when fresh', () => {
    setCache('profile', { name: 'Alice' })
    const result = getCache<{ name: string }>('profile', 'profile')
    expect(result).toEqual({ name: 'Alice' })
  })

  it('should return null for non-existent key', () => {
    const result = getCache('nonexistent', 'profile')
    expect(result).toBeNull()
  })

  it('should return null and remove expired cache', () => {
    // Set cache with an older timestamp
    const oldData = {
      data: { name: 'Old' },
      timestamp: Date.now() - CACHE_TTL.profile - 1000,
      version: 2, // current version
    }
    store.set('allye_profile', JSON.stringify(oldData))

    const result = getCache('profile', 'profile')
    expect(result).toBeNull()
    expect(mockLocalStorage.removeItem).toHaveBeenCalledWith('allye_profile')
  })

  it('should return null and remove cache with old version', () => {
    const oldVersionData = {
      data: { name: 'Old' },
      timestamp: Date.now(),
      version: 1, // old version
    }
    store.set('allye_profile', JSON.stringify(oldVersionData))

    const result = getCache('profile', 'profile')
    expect(result).toBeNull()
    expect(mockLocalStorage.removeItem).toHaveBeenCalledWith('allye_profile')
  })

  it('should return null for invalid JSON', () => {
    store.set('allye_profile', '{invalid json')
    const result = getCache('profile', 'profile')
    expect(result).toBeNull()
    expect(mockLocalStorage.removeItem).toHaveBeenCalledWith('allye_profile')
  })
})

// ---------------------------------------------------------------------------
// clearCache
// ---------------------------------------------------------------------------

describe('clearCache', () => {
  it('should remove specific key with allye_ prefix', () => {
    setCache('profile', { name: 'Alice' })
    clearCache('profile')
    expect(mockLocalStorage.removeItem).toHaveBeenCalledWith('allye_profile')
  })
})

// ---------------------------------------------------------------------------
// clearAllCache
// ---------------------------------------------------------------------------

describe('clearAllCache', () => {
  it('should remove all allye_ prefixed keys', () => {
    store.set('allye_profile', 'data1')
    store.set('allye_teams', 'data2')
    store.set('other_key', 'data3')

    clearAllCache()

    expect(store.has('allye_profile')).toBe(false)
    expect(store.has('allye_teams')).toBe(false)
    expect(store.has('other_key')).toBe(true)
  })

  it('should handle empty localStorage', () => {
    expect(() => clearAllCache()).not.toThrow()
  })

  it('clears the retired UI switch keys like any other allye_ key (ALY-78)', () => {
    store.set('allye_ui_version', 'v2')
    store.set('allye_ui_route_overrides', '{"memories":"v1"}')
    store.set('allye_profile_cache', 'data1')
    store.set('allye_current_team_id', 'team-a')
    store.set('allye_ui_version_extra', 'data2')
    store.set('other_key', 'data3')

    clearAllCache()

    expect(store.has('allye_ui_version')).toBe(false)
    expect(store.has('allye_ui_route_overrides')).toBe(false)
    expect(store.has('allye_profile_cache')).toBe(false)
    expect(store.has('allye_current_team_id')).toBe(false)
    expect(store.has('allye_ui_version_extra')).toBe(false)
    expect(store.has('other_key')).toBe(true)
  })
})
