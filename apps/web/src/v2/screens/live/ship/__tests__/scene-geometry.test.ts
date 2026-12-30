// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { THEME_IDS } from '@v2/tokens'
import { contrast } from '@v2/tokens/__tests__/contrast-util'

import { SHIP_BOX } from '../art/cruiser'
import { TEAM_COLOURS, shipPalette } from '../art/palette'
import { placeLabels, type LabelBox, type PlacedLabel } from '../scene/labels'
import { ZOOM_MAX, clampZoom, toArt, viewOf } from '../scene/view'

// ALY-325 AC-04, AC-08, AC-10, AC-13: names that never cover each other, the ship in its box, and readable colours in every theme.

const label = (id: string, x: number, y: number, over: Partial<LabelBox> = {}): LabelBox => ({ id, x, y, w: 80, h: 18, rank: 5, must: false, ...over })
const AREA = { w: 800, h: 500 }

function overlap(placed: readonly PlacedLabel[], boxes: readonly LabelBox[]) {
  const size = new Map(boxes.map((box) => [box.id, box]))
  return placed.some((a, i) =>
    placed.slice(i + 1).some((b) => {
      const [A, B] = [size.get(a.id)!, size.get(b.id)!]
      return a.left < b.left + B.w && b.left < a.left + A.w && a.top < b.top + B.h && b.top < a.top + A.h
    }),
  )
}

describe('names (AC-04)', () => {
  it('never overlap, however many stand together, and all stay in the view', () => {
    const crowd = Array.from({ length: 60 }, (_, i) => label(`n${i}`, 300 + (i % 8) * 22, 200 + Math.floor(i / 8) * 9, { rank: i % 6 }))
    const placed = placeLabels(crowd, AREA)
    expect(placed.length).toBeGreaterThan(8)
    expect(overlap(placed, crowd)).toBe(false)
    for (const { left, top } of placed) expect(left >= 0 && top >= 0 && left + 80 <= AREA.w && top + 18 <= AREA.h).toBe(true)
  })

  it('give way by importance, the first one on a tie', () => {
    const spot = [label('crew', 400, 200, { rank: 5 }), label('leader', 400, 200, { rank: 4 }), label('older', 400, 200, { rank: 4 })]
    const placed = placeLabels(spot, AREA)
    expect(placed.map((one) => one.id)).toEqual(['leader', 'older', 'crew'])
    expect(placed[0]).toMatchObject({ slot: 0, left: 360, top: 182 })
  })

  it('always show who needs the owner, in a crowd and off the view', () => {
    const needs = Array.from({ length: 12 }, (_, i) => label(`need${i}`, 400, 250, { rank: 0, must: true }))
    const rest = Array.from({ length: 40 }, (_, i) => label(`n${i}`, 400, 250))
    const boxes = [...rest, ...needs, label('away', -300, -40, { rank: 0, must: true })]
    const placed = placeLabels(boxes, AREA)
    expect(placed.filter((one) => one.id.startsWith('need') || one.id === 'away')).toHaveLength(13)
    expect(overlap(placed, boxes)).toBe(false)
  })

  it('leave the view controls free, and hold their place from frame to frame', () => {
    const [free] = placeLabels([label('a', 700, 465)], { ...AREA, taken: [{ left: 640, top: 440, w: 160, h: 60 }] })
    expect(free.top + 18).toBeLessThanOrEqual(440)
    expect(placeLabels([label('a', 400, 200)], AREA, new Map([['a', 1]]))[0].slot).toBe(1)
    expect(placeLabels([label('a', -5, 200)], AREA)).toEqual([])
  })
})

describe('the view (AC-08, AC-10)', () => {
  it.each([
    [1108, 818, 1],
    [390, 330, 2],
    [844, 200, 3],
  ])('shows the whole ship in %i by %i at %i', (w, h, dpr) => {
    const { scale, ox, oy } = viewOf({ w, h, dpr }, { zoom: 1, centre: null })
    expect(ox + SHIP_BOX.x * scale).toBeGreaterThanOrEqual(-1)
    expect(ox + (SHIP_BOX.x + SHIP_BOX.w) * scale).toBeLessThanOrEqual(w + 1)
    if (scale > 0.55) expect(oy + (SHIP_BOX.y + SHIP_BOX.h) * scale).toBeLessThanOrEqual(h + 1)
  })

  it('moves a zoomed ship no further than its edge, and knows the point under a click', () => {
    const size = { w: 800, h: 500, dpr: 1 }
    const view = viewOf(size, { zoom: 3, centre: [9999, 9999] })
    expect(Math.round(view.ox + (SHIP_BOX.x + SHIP_BOX.w) * view.scale)).toBe(792)
    const [x, y] = toArt(view, view.ox + 100 * view.scale, view.oy + 50 * view.scale)
    expect([x, y]).toEqual([100, 50])
    expect([clampZoom(0.1), clampZoom(99)]).toEqual([1, ZOOM_MAX])
  })
})

describe('colours (AC-13, BR-02)', () => {
  const INK = '#0a0f0d'

  it.each(THEME_IDS)('has readable names and no team in the colours of "needs you" in %s', (id) => {
    const palette = shipPalette(id)
    expect(palette.teams).toHaveLength(TEAM_COLOURS)
    for (const { main, text } of palette.teams) {
      expect(contrast(text, INK)).toBeGreaterThanOrEqual(4.5)
      expect(main).not.toBe(palette.warn)
    }
    expect(contrast(palette.warn, INK)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(palette.hull[6], INK)).toBeGreaterThanOrEqual(4.5)
  })

  it('falls back to the default theme on an unknown id', () => {
    expect(shipPalette('nope')).toEqual(shipPalette('allye'))
  })
})
