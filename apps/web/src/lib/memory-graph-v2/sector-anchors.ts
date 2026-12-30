import type { MemorySectorV2 } from '@/types/memory-graph-v2.types'

/** Sectors placed on the ring, in angular order (D-06). Preferences are not on the ring. */
export const RING_SECTOR_ORDER: readonly MemorySectorV2[] = [
  'decisions', 'plans', 'knowledge', 'patterns', 'incidents', 'sessions',
]

/** Link strength multiplier for edges between different sectors (D-07). */
export const CROSS_SECTOR_LINK_FACTOR = 0.3

const RING_BASE_RADIUS = 120
const RING_RADIUS_PER_SQRT_NODE = 18
/** Ring starts at the top of the canvas (screen y grows downwards). */
const RING_START_ANGLE = -Math.PI / 2
const DEFAULT_SEED_SPREAD = 30

export interface SectorAnchor {
  x: number
  y: number
  angle: number
}

/**
 * Anchor of each visible ring sector. Radius R = 120 + 18·sqrt(total ring nodes);
 * each sector's slice is proportional to sqrt(count) and its anchor sits at the
 * slice midpoint. Depends only on the counts and RING_SECTOR_ORDER.
 * Counts that are missing, 0, negative or not finite leave the sector out, and
 * non-ring sectors (preferences) are never in the map: callers must fall back
 * to {x:0,y:0} when a sector has no anchor.
 */
export function computeSectorAnchors(
  counts: Partial<Record<MemorySectorV2, number>>,
): Map<MemorySectorV2, SectorAnchor> {
  const anchors = new Map<MemorySectorV2, SectorAnchor>()
  const present = RING_SECTOR_ORDER
    .map(sector => ({ sector, count: counts[sector] ?? 0 }))
    .filter(({ count }) => Number.isFinite(count) && count > 0)
  if (present.length === 0) return anchors

  const total = present.reduce((acc, { count }) => acc + count, 0)
  const weightSum = present.reduce((acc, { count }) => acc + Math.sqrt(count), 0)
  const radius = RING_BASE_RADIUS + RING_RADIUS_PER_SQRT_NODE * Math.sqrt(total)

  let start = RING_START_ANGLE
  for (const { sector, count } of present) {
    const slice = (2 * Math.PI * Math.sqrt(count)) / weightSum
    const angle = start + slice / 2
    anchors.set(sector, { x: radius * Math.cos(angle), y: radius * Math.sin(angle), angle })
    start += slice
  }
  return anchors
}

/** FNV-1a 32-bit hash of a string. */
function hashString(value: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/**
 * Deterministic initial position near the anchor, at most `spread` away from it
 * (offset derived from a hash of `id`, never Math.random). When the node's sector
 * has no entry in computeSectorAnchors, pass {x:0,y:0} as the anchor.
 */
export function seedPosition(
  id: string,
  anchor: { x: number; y: number },
  spread: number = DEFAULT_SEED_SPREAD,
): { x: number; y: number } {
  const u = hashString(id) / 0xffffffff
  const v = hashString(id, 0x9e3779b9) / 0xffffffff
  const angle = 2 * Math.PI * u
  const distance = spread * Math.sqrt(v)
  return { x: anchor.x + distance * Math.cos(angle), y: anchor.y + distance * Math.sin(angle) }
}

/** Link strength multiplier: 1 within a sector, CROSS_SECTOR_LINK_FACTOR across sectors. */
export function linkStrengthFactor(a: MemorySectorV2, b: MemorySectorV2): number {
  return a === b ? 1 : CROSS_SECTOR_LINK_FACTOR
}
