import { createBrush, createCanvas, lighter } from './brush'
import { box, iso } from './cruiser'
import type { ShipPalette } from './palette'

// The shuttle that takes a pull request off the ship (ALY-267 AC-26, on ship A since ALY-325): parked on the near wing, nose outwards,
// it flies off when a session opens one, with a stripe in the colour of that team.

/** Its place on the wing, in floor units. */
const DOCK = { x: 3.7, y: 13.9, z: -1.2 } as const
const LEFT = 26
const TOP = 20
const WIDTH = 72
const HEIGHT = 56
/** Floor units flown at the end of the flight. */
const FLIGHT = 9
/** From here on it fades, before the edge of the art. */
const FADES_FROM = 0.55
const GLASS = '#41a6f6'

const [DOCK_X, DOCK_Y] = iso(DOCK.x, DOCK.y, DOCK.z)
/** Over the shuttle, for its words. */
export const SHUTTLE_SIGN = [DOCK_X - 6, DOCK_Y - 12] as const

/** `colour` null is the parked one, which belongs to nobody. */
export function createShuttles(p: ShipPalette): (colour: number | null) => HTMLCanvasElement | null {
  const made = new Map<number | null, HTMLCanvasElement>()
  return (colour) => {
    const held = made.get(colour)
    if (held !== undefined) return held
    const canvas = createCanvas(WIDTH, HEIGHT)
    const ctx = canvas.getContext('2d')
    if (ctx === null) return null
    ctx.translate(LEFT + 14 - DOCK_X, TOP - DOCK_Y)
    const b = createBrush(ctx)
    const { x, y, z } = DOCK
    const stripe = colour === null ? p.hull[4] : p.teams[colour].main
    box(b, [x - 0.5, y + 0.1, z + 0.15], [2.6, 0.9, 0.18], p.hull[5])
    box(b, [x, y, z + 0.1], [1.6, 2.1, 0.65], p.hull[6])
    box(b, [x, y + 0.5, z + 0.75], [1.6, 0.35, 0.06], stripe)
    box(b, [x + 0.3, y + 1, z + 0.75], [1, 0.8, 0.4], lighter(GLASS, 0.15))
    box(b, [x + 0.25, y + 2.1, z + 0.15], [1.1, 0.5, 0.4], p.hull[5])
    made.set(colour, canvas)
    return canvas
  }
}

/** `k` is 0 on the wing and 1 when it is gone. */
export function drawShuttle(ctx: CanvasRenderingContext2D, image: HTMLCanvasElement, k: number, t: number): void {
  const far = k * k * FLIGHT
  const x = Math.round(DOCK_X - LEFT - 14 - far * 16)
  const y = Math.round(DOCK_Y - TOP + far * 8 - Math.min(1, k * 4) * 6)
  ctx.globalAlpha = k <= FADES_FROM ? 1 : Math.max(0, 1 - (k - FADES_FROM) / (1 - FADES_FROM))
  if (k > 0) {
    const long = 5 + (Math.floor(t * 12) % 2) * 4
    for (let i = 0; i < long; i += 1) {
      ctx.fillStyle = i < 3 ? '#fff6d8' : '#ff9f45'
      ctx.fillRect(x + LEFT + 20 + i * 2, y + TOP - 2 - i, 3, 3)
    }
  }
  ctx.drawImage(image, x, y)
  ctx.globalAlpha = 1
}
