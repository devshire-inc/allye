// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { getCategoryFromTags, getCategoryColor, MEMORY_CATEGORIES, CATEGORY_COLORS, CATEGORY_LABELS } from '../memory-category'

describe('getCategoryFromTags', () => {
  it('returns null for null tags', () => {
    expect(getCategoryFromTags(null)).toBeNull()
  })

  it('returns null for undefined tags', () => {
    expect(getCategoryFromTags(undefined)).toBeNull()
  })

  it('returns null for empty tags', () => {
    expect(getCategoryFromTags([])).toBeNull()
  })

  it('returns category for known first tag', () => {
    expect(getCategoryFromTags(['session', 'other'])).toBe('session')
    expect(getCategoryFromTags(['decision'])).toBe('decision')
    expect(getCategoryFromTags(['architecture'])).toBe('architecture')
    expect(getCategoryFromTags(['planning'])).toBe('planning')
    expect(getCategoryFromTags(['snippet'])).toBe('snippet')
    expect(getCategoryFromTags(['context'])).toBe('context')
    expect(getCategoryFromTags(['session-state'])).toBe('session-state')
  })

  it('returns null for unknown first tag', () => {
    expect(getCategoryFromTags(['unknown'])).toBeNull()
  })

  it('is case insensitive', () => {
    expect(getCategoryFromTags(['SESSION'])).toBe('session')
    expect(getCategoryFromTags(['Decision'])).toBe('decision')
  })

  it('trims whitespace', () => {
    expect(getCategoryFromTags([' session '])).toBe('session')
  })

  it('returns null for empty string tag', () => {
    expect(getCategoryFromTags([''])).toBeNull()
  })
})

describe('getCategoryColor', () => {
  it('returns muted color for null', () => {
    expect(getCategoryColor(null)).toBe('hsl(var(--muted-foreground))')
  })

  it('returns color for known category', () => {
    expect(getCategoryColor('session')).toBe('#22c55e')
    expect(getCategoryColor('decision')).toBe('#f59e0b')
  })
})

describe('constants', () => {
  it('MEMORY_CATEGORIES has 7 items', () => {
    expect(MEMORY_CATEGORIES).toHaveLength(7)
  })

  it('CATEGORY_COLORS covers all categories', () => {
    for (const cat of MEMORY_CATEGORIES) {
      expect(CATEGORY_COLORS[cat]).toBeDefined()
    }
  })

  it('CATEGORY_LABELS covers all categories', () => {
    for (const cat of MEMORY_CATEGORIES) {
      expect(CATEGORY_LABELS[cat]).toBeDefined()
    }
  })
})
