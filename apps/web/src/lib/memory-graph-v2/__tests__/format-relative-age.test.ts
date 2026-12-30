// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { formatRelativeAge } from '../format-relative-age'

describe('formatRelativeAge (AC-16, D-09)', () => {
  const NOW = new Date('2026-10-13T12:00:00Z')
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => { vi.useRealTimers() })

  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
  const H = 60 * 60 * 1000
  const D = 24 * H

  it('says "just now" under one hour', () => {
    expect(formatRelativeAge(ago(10 * 60 * 1000))).toBe('just now')
  })

  it('uses English unit suffixes for hours, days, weeks and months', () => {
    expect(formatRelativeAge(ago(3 * H))).toBe('3h')
    expect(formatRelativeAge(ago(2 * D))).toBe('2d')
    expect(formatRelativeAge(ago(15 * D))).toBe('2w')
    expect(formatRelativeAge(ago(70 * D))).toBe('2mo')
  })
})
