import { SHIP_BOX } from '../art/cruiser'
import type { Point } from '../art/brush'

// How the art lies in the scene (ALY-325 AC-08, AC-10): the whole ship fits at zoom 1, and zoomed in it can be moved until its edge.
// Pure: CSS pixels of the scene in, scale and offset out.

export const ZOOM_MAX = 4
export const ZOOM_STEP = 1.35
const PAD = 8
const MIN_SCALE = 0.55

export interface SceneSize {
  w: number
  h: number
  dpr: number
  /** Taken by the now card: the ship fits below it. */
  top?: number
}

export interface ShipView {
  scale: number
  ox: number
  oy: number
}

export interface ViewWish {
  zoom: number
  /** The art point in the middle of the scene; null is the middle of the ship. */
  centre: Point | null
}

/** Whole device pixels per art pixel from 2 up, quarters below: the pixels stay as even as the size allows. */
function crisp(scale: number, dpr: number): number {
  const device = scale * dpr
  return device >= 2 ? Math.floor(device + 0.04) / dpr : Math.max(MIN_SCALE, Math.floor(device * 4) / 4 / dpr)
}

function offset(size: number, from: number, length: number, scale: number, centre: number): number {
  const wide = length * scale
  // Smaller than the scene: in the middle. Larger: no further than its edges.
  if (wide <= size - PAD * 2) return Math.round(size / 2 - (from + length / 2) * scale)
  const wanted = size / 2 - centre * scale
  return Math.round(Math.min(PAD - from * scale, Math.max(size - PAD - (from + length) * scale, wanted)))
}

/** The point of the scene the view turns around: the middle of its free part. */
export const middle = ({ w, h, top = 0 }: SceneSize): Point => [w / 2, top + (h - top) / 2]

export function viewOf({ w, h: whole, dpr, top = 0 }: SceneSize, { zoom, centre }: ViewWish): ShipView {
  const h = whole - top
  const fit = Math.min((w - PAD * 2) / SHIP_BOX.w, (h - PAD * 2) / SHIP_BOX.h)
  const scale = crisp(fit * zoom, dpr)
  const [cx, cy] = centre ?? [SHIP_BOX.x + SHIP_BOX.w / 2, SHIP_BOX.y + SHIP_BOX.h / 2]
  return { scale, ox: offset(w, SHIP_BOX.x, SHIP_BOX.w, scale, cx), oy: top + offset(h, SHIP_BOX.y, SHIP_BOX.h, scale, cy) }
}

export const clampZoom = (zoom: number) => Math.min(ZOOM_MAX, Math.max(1, zoom))

/** The art point under a point of the scene. */
export const toArt = ({ scale, ox, oy }: ShipView, x: number, y: number): Point => [(x - ox) / scale, (y - oy) / scale]
