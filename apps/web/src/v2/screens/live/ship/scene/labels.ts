import type { CrewLook } from '../model/teams'
import type { ShipView } from './view'

// Where the names stand over the crew (ALY-325 AC-04): the important ones first, each at the nearest free place, nobody over anybody,
// and never over a head, because the hat says the job and the team. Pure geometry in CSS pixels of the scene.

export interface LabelBox {
  id: string
  /** Lower is more important; equal ones keep the order given. */
  rank: number
  /** Always shown: needs you, and who the owner points at. */
  must: boolean
  /** The middle of the label's foot, over the head; for a badge, the feet of its person. */
  x: number
  y: number
  w: number
  h: number
  /** A badge stands beside the body: this many pixels per art pixel. */
  badge?: number
}

export interface PlacedLabel {
  id: string
  left: number
  top: number
  /** Which of the tries it took; the next frame starts with it, so a name does not jump about. */
  slot: number
}

export interface LabelArea {
  w: number
  h: number
  /** Where no name may stand: the view controls and the heads. */
  taken?: readonly LabelRect[]
}

export interface LabelRect {
  left: number
  top: number
  w: number
  h: number
}

type Offset = readonly [dx: number, dy: number]

const GAP = 2
const NAME = { w: 80, h: 20 } as const
/** Over the head, then the nearest places around it, in label widths and heights: up before down, as a name belongs over its person. */
const RINGS = Array.from({ length: 13 }, (_, i) => (i - 6) * 0.3)
  .flatMap((dx) => Array.from({ length: 33 }, (_, i): Offset => [dx, (i - 16) * 0.5]))
  .map((at) => ({ at, far: Math.hypot(at[0] * NAME.w, at[1] * NAME.h * (at[1] > 0 ? 1.4 : 1)) }))
  .sort((a, b) => a.far - b.far)
const AROUND: readonly Offset[] = RINGS.map(({ at }) => at)
const within = (px: number) => RINGS.filter(({ far }) => far <= px).length
/** Further away, in pixels, nobody knows whose name it is. */
const NEAR = within(64)
/** A name on one of these tries stands at its person; one further away needs the letter beside the person too. */
export const AT_HAND = within(30)
/**
 * The middle of a badge from the feet, in art pixels, and which way its own size moves it: beside the body first, then a step to the
 * side, by the feet, and last on the body itself.
 */
const BESIDE: readonly (readonly [x: number, y: number, side: -1 | 0 | 1])[] = [
  ...[-8, 0, -15, 8].flatMap((y) => [[13, y, 1], [-13, y, -1]] as const),
  ...[10, 14].flatMap((y) => [[0, y, 0], [7, y, 0], [-7, y, 0]] as const),
  ...[-8, 0, -15, 8, 14, -22].flatMap((y) => [[18, y, 1], [-18, y, -1]] as const),
  ...[-4, 0, 4].flatMap((y) => [[0, y, 0], [8, y, 0], [-8, y, 0]] as const),
  ...[-8, 4, 14, -22].flatMap((y) => [[23, y, 1], [-23, y, -1]] as const),
]

/** The hourglass of a running command, from the feet: beside the body, where it is over nobody's head. */
export const HOURGLASS = { x: -20, y: -17, w: 9, h: 11 } as const

/** The head with its hat from the feet up, in art pixels: the scout's antenna is higher. */
const HEAD_BOX = { half: 12, top: 42, antenna: 46, chin: 18 } as const

export function headBox(feet: readonly [x: number, y: number], look: CrewLook, { scale, ox, oy }: ShipView): LabelRect {
  const top = look === 'scout' ? HEAD_BOX.antenna : HEAD_BOX.top
  return { left: ox + (feet[0] - HEAD_BOX.half) * scale, top: oy + (feet[1] - top) * scale, w: HEAD_BOX.half * 2 * scale, h: (top - HEAD_BOX.chin) * scale }
}

export function hourglassBox(feet: readonly [x: number, y: number], { scale, ox, oy }: ShipView): LabelRect {
  return { left: ox + (feet[0] + HOURGLASS.x) * scale, top: oy + (feet[1] + HOURGLASS.y) * scale, w: HOURGLASS.w * scale, h: HOURGLASS.h * scale }
}

const overlaps = (a: LabelRect, b: LabelRect, gap: number) => a.left < b.left + b.w + gap && b.left < a.left + a.w + gap && a.top < b.top + b.h + gap && b.top < a.top + a.h + gap

const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), Math.max(0, max))

/** A label over somebody outside the view is not shown, unless it must: then it waits at the edge. */
export function placeLabels(labels: readonly LabelBox[], area: LabelArea, last: ReadonlyMap<string, number> = new Map()): PlacedLabel[] {
  const placed: (PlacedLabel & LabelRect)[] = []
  const taken = area.taken ?? []
  const inOrder = labels.map((label, i) => ({ label, i })).sort((a, b) => a.label.rank - b.label.rank || a.i - b.i)
  for (const { label } of inOrder) {
    const { id, x, y, w, h, must, badge } = label
    if (!must && (x < 0 || x > area.w || y < 0 || y > area.h + h)) continue
    const boxAt = (slot: number) => {
      let left: number
      let top: number
      if (badge === undefined) {
        const [dx, dy] = AROUND[slot]
        left = x - w / 2 + dx * (w + GAP)
        top = y - h + dy * (h + GAP)
      } else {
        const [dx, dy, side] = BESIDE[slot]
        left = x + dx * badge + (side * w) / 2 - w / 2
        top = y + dy * badge - h / 2
      }
      return { id, slot, w, h, left: Math.round(clamp(left, area.w - w)), top: Math.round(clamp(top, area.h - h)) }
    }
    const free = (box: LabelRect) => !placed.some((other) => overlaps(box, other, badge === undefined ? GAP : 1)) && !taken.some((other) => overlaps(box, other, 0))
    const tries = badge !== undefined ? BESIDE.length : must ? AROUND.length : NEAR
    const held = last.get(id)
    let box = held === undefined || held >= tries ? undefined : boxAt(held)
    if (box === undefined || !free(box)) {
      box = undefined
      for (let slot = 0; slot < tries && box === undefined; slot += 1) {
        const candidate = boxAt(slot)
        if (free(candidate)) box = candidate
      }
    }
    if (box !== undefined) placed.push(box)
  }
  return placed.map(({ id, left, top, slot }) => ({ id, left, top, slot }))
}
