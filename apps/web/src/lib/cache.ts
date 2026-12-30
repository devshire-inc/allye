/**
 * LocalStorage Cache Helper
 * Provides typed caching with configurable TTL per key
 */

// Increment this when making breaking changes to invalidate all old cache
const CACHE_VERSION = 2

// TTL configuration in milliseconds
export const CACHE_TTL = {
  profile: 10 * 60 * 1000,      // 10 minutes
  teams: 10 * 60 * 1000,        // 10 minutes
} as const

export type CacheKey = keyof typeof CACHE_TTL

interface CachedData<T> {
  data: T
  timestamp: number
  version?: number
}

/**
 * Get cached data from localStorage
 * Returns null if cache doesn't exist, is expired, or has old version
 */
export function getCache<T>(key: string, ttlKey: CacheKey): T | null {
  try {
    const cached = localStorage.getItem(`allye_${key}`)
    if (!cached) return null

    const { data, timestamp, version }: CachedData<T> = JSON.parse(cached)

    // Invalidate cache from old versions
    if (version !== CACHE_VERSION) {
      localStorage.removeItem(`allye_${key}`)
      return null
    }

    const ttl = CACHE_TTL[ttlKey]
    const isExpired = Date.now() - timestamp > ttl

    if (isExpired) {
      localStorage.removeItem(`allye_${key}`)
      return null
    }

    return data
  } catch {
    localStorage.removeItem(`allye_${key}`)
    return null
  }
}

/**
 * Set data in localStorage cache
 */
export function setCache<T>(key: string, data: T): void {
  const cached: CachedData<T> = { data, timestamp: Date.now(), version: CACHE_VERSION }
  localStorage.setItem(`allye_${key}`, JSON.stringify(cached))
}

/**
 * Clear specific cache entry
 */
export function clearCache(key: string): void {
  localStorage.removeItem(`allye_${key}`)
}

/**
 * Clear all allye cache entries
 */
export function clearAllCache(): void {
  const keysToRemove: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith('allye_')) {
      keysToRemove.push(key)
    }
  }
  keysToRemove.forEach((key) => localStorage.removeItem(key))
}
