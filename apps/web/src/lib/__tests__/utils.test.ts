// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { cn } from '../utils'

// ---------------------------------------------------------------------------
// cn() — clsx + tailwind-merge wrapper
// ---------------------------------------------------------------------------

describe('cn', () => {
  it('should merge class names', () => {
    expect(cn('px-2', 'py-1')).toBe('px-2 py-1')
  })

  it('should handle conditional classes', () => {
    const isActive = true
    const result = cn('base', isActive && 'active')
    expect(result).toContain('base')
    expect(result).toContain('active')
  })

  it('should filter falsy values', () => {
    const result = cn('base', false, null, undefined, 0, '')
    expect(result).toBe('base')
  })

  it('should merge conflicting Tailwind classes', () => {
    // tailwind-merge should resolve conflicts
    const result = cn('px-2', 'px-4')
    expect(result).toBe('px-4')
  })

  it('should merge conflicting color classes', () => {
    const result = cn('text-red-500', 'text-blue-500')
    expect(result).toBe('text-blue-500')
  })

  it('should handle empty input', () => {
    expect(cn()).toBe('')
  })

  it('should handle arrays of classes', () => {
    const result = cn(['px-2', 'py-1'], 'mt-4')
    expect(result).toContain('px-2')
    expect(result).toContain('py-1')
    expect(result).toContain('mt-4')
  })
})
