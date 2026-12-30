// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  CROSS_SECTOR_LINK_FACTOR,
  RING_SECTOR_ORDER,
  computeSectorAnchors,
  linkStrengthFactor,
  seedPosition,
} from '@/lib/memory-graph-v2/sector-anchors'
import type { MemorySectorV2 } from '@/types/memory-graph-v2.types'

const TWO_PI = Math.PI * 2

/** Angular distance between two angles, normalised to [0, π]. */
const angleGap = (a: number, b: number) => {
  const d = Math.abs(((a - b) % TWO_PI + TWO_PI) % TWO_PI)
  return Math.min(d, TWO_PI - d)
}

describe('RING_SECTOR_ORDER', () => {
  it('follows the ring order of D-06 and leaves preferences out', () => {
    expect(RING_SECTOR_ORDER).toEqual(['decisions', 'plans', 'knowledge', 'patterns', 'incidents', 'sessions'])
    expect(RING_SECTOR_ORDER).not.toContain('preferences')
  })
})

describe('computeSectorAnchors', () => {
  it('places every anchor on a ring of radius 120 + 18 * sqrt(total)', () => {
    const counts = { decisions: 9, plans: 4, knowledge: 16, sessions: 7 }
    const R = 120 + 18 * Math.sqrt(36)
    const anchors = computeSectorAnchors(counts)
    expect(anchors.size).toBe(4)
    for (const a of anchors.values()) {
      expect(Math.hypot(a.x, a.y)).toBeCloseTo(R, 6)
      expect(a.x).toBeCloseTo(R * Math.cos(a.angle), 6)
      expect(a.y).toBeCloseTo(R * Math.sin(a.angle), 6)
    }
  })

  it('ignores non-ring sectors in the radius and leaves them out of the map', () => {
    const anchors = computeSectorAnchors({ decisions: 16, preferences: 100 })
    expect(anchors.has('preferences')).toBe(false)
    const a = anchors.get('decisions')
    expect(Math.hypot(a.x, a.y)).toBeCloseTo(120 + 18 * 4, 6)
  })

  it('leaves sectors with count 0 or missing out of the map', () => {
    const anchors = computeSectorAnchors({ decisions: 3, plans: 0, knowledge: 2 })
    expect([...anchors.keys()].sort()).toEqual(['decisions', 'knowledge'])
  })

  it('puts a single sector at the bottom of the ring (angle π/2)', () => {
    const anchors = computeSectorAnchors({ plans: 4 })
    expect(anchors.size).toBe(1)
    const a = anchors.get('plans')
    expect(a.angle).toBeCloseTo(Math.PI / 2, 6)
    expect(Math.hypot(a.x, a.y)).toBeCloseTo(156, 6)
  })

  it('ignores an infinite count and keeps the other anchors finite', () => {
    const anchors = computeSectorAnchors({ plans: Infinity, sessions: 2 })
    expect([...anchors.keys()]).toEqual(['sessions'])
    const a = anchors.get('sessions')
    expect(Number.isFinite(a.x)).toBe(true)
    expect(Number.isFinite(a.y)).toBe(true)
    expect(Number.isFinite(a.angle)).toBe(true)
  })

  it('ignores NaN and negative counts', () => {
    const anchors = computeSectorAnchors({ plans: NaN, knowledge: -3, sessions: 2 })
    expect([...anchors.keys()]).toEqual(['sessions'])
    expect(Math.hypot(anchors.get('sessions').x, anchors.get('sessions').y)).toBeCloseTo(120 + 18 * Math.sqrt(2), 6)
  })

  it('returns an empty map when nothing is visible', () => {
    expect(computeSectorAnchors({}).size).toBe(0)
  })

  it('gives each sector an angular slice proportional to sqrt(count), in ring order', () => {
    const counts: Partial<Record<MemorySectorV2, number>> = {
      decisions: 1, plans: 4, knowledge: 9, patterns: 16, incidents: 25, sessions: 36,
    }
    const anchors = computeSectorAnchors(counts)
    const weights = RING_SECTOR_ORDER.map(s => Math.sqrt(counts[s]))
    const sum = weights.reduce((acc, w) => acc + w, 0)
    // Gap between consecutive midpoints = half of each neighbouring slice.
    for (let i = 0; i < RING_SECTOR_ORDER.length - 1; i++) {
      const cur = anchors.get(RING_SECTOR_ORDER[i])
      const next = anchors.get(RING_SECTOR_ORDER[i + 1])
      const expected = (TWO_PI * (weights[i] + weights[i + 1])) / (2 * sum)
      const delta = ((next.angle - cur.angle) % TWO_PI + TWO_PI) % TWO_PI
      expect(delta).toBeCloseTo(expected, 6)
    }
  })

  it('splits the ring equally between two sectors with equal counts', () => {
    const anchors = computeSectorAnchors({ decisions: 5, sessions: 5 })
    expect(angleGap(anchors.get('decisions').angle, anchors.get('sessions').angle)).toBeCloseTo(Math.PI, 6)
  })

  it('does not depend on the key order of the counts', () => {
    const a = computeSectorAnchors({ decisions: 3, plans: 7, knowledge: 1, incidents: 12, sessions: 2 })
    const b = computeSectorAnchors({ sessions: 2, incidents: 12, knowledge: 1, plans: 7, decisions: 3 })
    expect([...b.entries()].sort()).toEqual([...a.entries()].sort())
    for (const [sector, anchor] of a) expect(b.get(sector)).toEqual(anchor)
  })

  it('is deterministic across calls', () => {
    const counts = { decisions: 3, patterns: 8 }
    expect(computeSectorAnchors(counts)).toEqual(computeSectorAnchors(counts))
  })
})

describe('seedPosition', () => {
  const anchor = { x: 100, y: -50 }

  it('returns the same position for the same id and anchor', () => {
    expect(seedPosition('node-42', anchor)).toEqual(seedPosition('node-42', anchor))
  })

  it('stays within the default spread of the anchor', () => {
    for (let i = 0; i < 200; i++) {
      const p = seedPosition(`id-${i}`, anchor)
      expect(Math.hypot(p.x - anchor.x, p.y - anchor.y)).toBeLessThanOrEqual(30)
    }
  })

  it('stays within a custom spread of the anchor', () => {
    for (let i = 0; i < 200; i++) {
      const p = seedPosition(`uuid-${i}-x`, anchor, 5)
      expect(Math.hypot(p.x - anchor.x, p.y - anchor.y)).toBeLessThanOrEqual(5)
    }
  })

  it('spreads different ids to different positions', () => {
    const positions = new Set(
      Array.from({ length: 50 }, (_, i) => {
        const p = seedPosition(`n${i}`, anchor)
        return `${p.x.toFixed(4)},${p.y.toFixed(4)}`
      }),
    )
    expect(positions.size).toBeGreaterThan(45)
  })
})

describe('linkStrengthFactor', () => {
  it('keeps full strength for links within one sector', () => {
    expect(linkStrengthFactor('decisions', 'decisions')).toBe(1)
  })

  it('weakens links across sectors by CROSS_SECTOR_LINK_FACTOR (0.3)', () => {
    expect(CROSS_SECTOR_LINK_FACTOR).toBe(0.3)
    expect(linkStrengthFactor('decisions', 'plans')).toBe(0.3)
    expect(linkStrengthFactor('preferences', 'sessions')).toBe(CROSS_SECTOR_LINK_FACTOR)
  })
})
