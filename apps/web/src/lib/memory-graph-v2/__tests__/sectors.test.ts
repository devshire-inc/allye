// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { SECTOR_ORDER, SECTOR_COLORS } from '../sectors'

describe('sectors', () => {
  it('has exactly the 7 sectors, each with a color, matching backend MEMORY_SECTORS', () => {
    expect(SECTOR_ORDER).toHaveLength(7)
    expect(new Set(SECTOR_ORDER)).toEqual(new Set([
      'decisions', 'knowledge', 'patterns', 'incidents', 'plans', 'preferences', 'sessions',
    ]))
    SECTOR_ORDER.forEach((s) => expect(SECTOR_COLORS[s]).toMatch(/^#[0-9a-f]{6}$/))
  })
})
