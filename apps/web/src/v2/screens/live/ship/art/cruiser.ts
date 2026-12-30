import { OUTLINE, createBrush, createCanvas, darker, lighter, mix, type Brush, type Point } from './brush'
import type { ShipPalette } from './palette'

// Ship A, the isometric cruiser (ALY-325 D-01). Floor units are turned into art pixels by `iso`; one unit is 16 art pixels wide.
// The hull and the rooms are drawn once per theme in two layers, with the upper row of rooms between them; what moves is `drawLive`.

export const ART_W = 600
export const ART_H = 356
/** The part of the art the ship fills, for the fit of the view. */
export const SHIP_BOX = { x: 52, y: 12, w: 548, h: 330 } as const

const ORIGIN_X = 264
const ORIGIN_Y = 48
const TILE = 16

/** Floor position (and height) to art pixels. */
export const iso = (x: number, y: number, z = 0): Point => [Math.round(ORIGIN_X + (x - y) * TILE), Math.round(ORIGIN_Y + ((x + y) * TILE) / 2 - z * TILE)]

const PLAN: readonly Point[] = [[-1, 0.2], [0.2, -1], [17, -1], [21, 0.6], [23.6, 3.4], [24.4, 6], [23.6, 8.6], [21, 11.4], [17, 13], [0.2, 13], [-1, 11.8]]
const BRIDGE: readonly Point[] = [[17.3, 0], [20.6, 1], [22.8, 3.6], [23.5, 6], [22.8, 8.4], [20.6, 11], [17.3, 12]]
const ENGINES = [2.2, 6, 9.8]
const BLUE = '#41a6f6'
const SHIELD_BLUE = '#5b9bff'
const VIOLET = '#b893f0'
const GOLD = '#ffd75e'

/** `under`: behind the crew of the upper rooms; `over`: behind the lower rooms' crew; `bridge`: among the Commanders. */
export type LiveLayer = 'under' | 'over' | 'bridge'

interface Desk {
  x: number
  y: number
  screen: string
  layer: LiveLayer
}

const deskList = (p: ShipPalette): Desk[] => [
  { x: 3, y: 0.4, screen: p.accent, layer: 'under' },
  { x: 6, y: 0.4, screen: BLUE, layer: 'under' },
  { x: 8.8, y: 0.4, screen: VIOLET, layer: 'under' },
  { x: 11.6, y: 0.4, screen: SHIELD_BLUE, layer: 'under' },
  { x: 15, y: 0.4, screen: SHIELD_BLUE, layer: 'under' },
  { x: 5.2, y: 7.3, screen: p.accent, layer: 'over' },
  { x: 9.3, y: 7.3, screen: BLUE, layer: 'over' },
  { x: 11.8, y: 7.3, screen: VIOLET, layer: 'over' },
  { x: 15, y: 7.3, screen: VIOLET, layer: 'over' },
]

function seeded(seed: number) {
  let s = seed
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

function quad(b: Brush, corners: readonly [Point, Point, Point, Point], c: string, outline: string | null = OUTLINE) {
  b.poly(corners, c)
  if (outline !== null) b.loop(corners, outline)
}

export function box(b: Brush, [x, y, z]: readonly [number, number, number], [w, d, h]: readonly [number, number, number], c: string) {
  quad(b, [iso(x, y + d, z), iso(x + w, y + d, z), iso(x + w, y + d, z + h), iso(x, y + d, z + h)], mix(c, OUTLINE, 0.22))
  quad(b, [iso(x + w, y, z), iso(x + w, y + d, z), iso(x + w, y + d, z + h), iso(x + w, y, z + h)], mix(c, OUTLINE, 0.42))
  quad(b, [iso(x, y, z + h), iso(x + w, y, z + h), iso(x + w, y + d, z + h), iso(x, y + d, z + h)], c)
}

function builder(b: Brush, p: ShipPalette) {
  const { hull } = p
  const shades = (c: string, strength = 0.24): [string, string] => [mix(hull[1]!, c, strength), mix(hull[1]!, c, strength * 1.45)]
  return {
    shades,
    tiles(x0: number, y0: number, w: number, d: number, c: string) {
      const pair = shades(c)
      for (let x = 0; x < w; x += 1) {
        for (let y = 0; y < d; y += 1) {
          const right = Math.min(x0 + x + 1, x0 + w)
          b.poly([iso(x0 + x, y0 + y), iso(right, y0 + y), iso(right, y0 + y + 1), iso(x0 + x, y0 + y + 1)], pair[(x + y) % 2]!)
        }
      }
    },
    /** A wall along x, seen from the front. */
    wallX(from: number, to: number, y: number, h: number) {
      quad(b, [iso(from, y), iso(to, y), iso(to, y, h), iso(from, y, h)], mix(hull[4]!, hull[3]!, 0.4))
      b.line(iso(from, y, h), iso(to, y, h), hull[6]!, 2)
    },
    wallY(x: number, from: number, to: number, h: number) {
      quad(b, [iso(x, from), iso(x, to), iso(x, to, h), iso(x, from, h)], hull[3]!)
      b.line(iso(x, from, h), iso(x, to, h), hull[6]!, 2)
    },
    desk({ x, y, screen }: Desk) {
      box(b, [x, y, 0], [1.8, 0.9, 0.75], hull[4]!)
      box(b, [x + 0.3, y + 0.1, 0.75], [1.2, 0.2, 0.95], hull[1]!)
      quad(b, [iso(x + 0.4, y + 0.31, 0.85), iso(x + 1.4, y + 0.31, 0.85), iso(x + 1.4, y + 0.31, 1.6), iso(x + 0.4, y + 0.31, 1.6)], darker(screen, 0.75), null)
    },
    shelf(x: number, y: number, w: number) {
      const books = ['#c0405a', '#41a6f6', '#d58a3a', '#38b764', '#8f63d6', '#e6e0cc']
      box(b, [x, y, 0], [w, 0.6, 2.4], '#6b4a2e')
      for (let row = 0; row < 3; row += 1) {
        const z = 0.12 + row * 0.76
        for (let i = 0; i < w * 5 - 1; i += 1) {
          const bx = x + 0.1 + i * 0.2
          quad(b, [iso(bx, y + 0.61, z), iso(bx + 0.17, y + 0.61, z), iso(bx + 0.17, y + 0.61, z + 0.48), iso(bx, y + 0.61, z + 0.48)], books[(i * 7 + row * 2) % 6]!, null)
        }
      }
    },
  }
}

function drawHull(b: Brush, p: ShipPalette) {
  const { hull, accent } = p
  for (const y of ENGINES) box(b, [-2.7, y - 0.9, -1.7], [1.9, 1.8, 1.5], hull[4]!)
  // The wing on the near side.
  quad(b, [iso(2, 13, -1.2), iso(12, 13, -1.2), iso(6, 17.2, -1.2), iso(1.6, 17.2, -1.2)], hull[4]!)
  quad(b, [iso(1.6, 17.2, -1.7), iso(6, 17.2, -1.7), iso(6, 17.2, -1.2), iso(1.6, 17.2, -1.2)], hull[2]!)
  quad(b, [iso(6, 17.2, -1.7), iso(12, 13, -1.7), iso(12, 13, -1.2), iso(6, 17.2, -1.2)], hull[2]!)
  b.line(iso(2.6, 16.6, -1.2), iso(5.8, 16.6, -1.2), accent, 2)
  b.line(iso(3, 14.2, -1.2), iso(9.8, 14.2, -1.2), accent)
  PLAN.forEach((from, i) => {
    const to = PLAN[(i + 1) % PLAN.length]!
    const nx = to[1] - from[1]
    const ny = from[0] - to[0]
    if (nx + ny <= 0.01) return
    quad(b, [iso(...from, -2.4), iso(...to, -2.4), iso(...to), iso(...from)], mix(hull[4]!, hull[2]!, nx > Math.abs(ny) ? 0.5 : 0), null)
    b.line(iso(...from, -1), iso(...to, -1), accent, 2)
    b.line(iso(...from, -1.7), iso(...to, -1.7), hull[2]!)
    b.line(iso(...from, -2.4), iso(...to, -2.4), OUTLINE, 2)
    b.line(iso(...from, -2.4), iso(...from), hull[2]!)
  })
  const deck = PLAN.map(([x, y]) => iso(x, y))
  b.poly(deck, hull[5]!)
  b.loop(deck, OUTLINE, 2)
  b.poly(PLAN.map(([x, y]) => iso(x + (x > 11 ? -0.5 : 0.5), y + (y > 6 ? -0.5 : 0.5))), hull[2]!)
}

const lampOf = (x: number): [Point, Point, Point, Point] => [iso(x, 5.9), iso(x + 0.8, 5.9), iso(x + 0.8, 6.1), iso(x, 6.1)]

function drawBack(b: Brush, p: ShipPalette) {
  const { hull, accent } = p
  const make = builder(b, p)
  drawHull(b, p)
  make.tiles(0, 5, 17, 2, hull[5]!)
  for (let x = 1; x < 17; x += 2) quad(b, lampOf(x), accent, null)
  make.tiles(0, 0, 5.5, 5, accent)
  make.tiles(5.5, 0, 5.5, 5, BLUE)
  make.tiles(11, 0, 6, 5, '#5b8cf0')
  make.tiles(0, 7, 5, 5, '#b9824a')
  make.tiles(5, 7, 6.5, 5, '#ef7d57')
  make.tiles(11.5, 7, 5.5, 5, '#8f63d6')
  const carpet = make.shades('#33488f', 0.45)
  const bridge = BRIDGE.map(([x, y]) => iso(x, y))
  b.poly(bridge, (x, y) => carpet[((x >> 3) + (y >> 2)) % 2]!)
  b.loop(bridge, accent)

  make.wallY(0, 0, 5, 2.2)
  make.wallX(0, 17, 0, 2.2)
  const random = seeded(7)
  for (const [from, to] of [[0.8, 4.8], [6.3, 10.3], [11.8, 16.2]] as const) {
    quad(b, [iso(from, 0, 1.1), iso(to, 0, 1.1), iso(to, 0, 1.8), iso(from, 0, 1.8)], '#05070d', hull[2]!)
    for (let i = 0; i < 9; i += 1) b.rect(...iso(from + 0.2 + random() * (to - from - 0.4), 0, 1.2 + random() * 0.5), 1, 1, i % 3 ? '#dfe8f0' : accent)
  }
  const [dishX, dishY] = iso(1.5, 1.9)
  b.block(dishX - 6, dishY - 6, 12, 6, hull[3]!)
  b.rect(dishX - 2, dishY - 16, 4, 10, hull[4]!)
  b.ellipse(dishX, dishY - 24, 14, 12, OUTLINE)
  b.ellipse(dishX, dishY - 24, 13, 11, hull[6]!)
  b.ellipse(dishX + 2, dishY - 23, 10, 8, hull[4]!)
  b.ellipse(dishX + 3, dishY - 22, 6, 5, hull[3]!)
  b.rect(dishX + 2, dishY - 24, 8, 1, hull[7]!)
  b.rect(dishX + 9, dishY - 27, 4, 4, accent)
  for (const desk of deskList(p)) if (desk.layer === 'under') make.desk(desk)
  make.wallY(5.5, 0, 3.3, 1.1)
  make.wallY(11, 0, 3.3, 1.1)
  make.wallY(17.2, 0, 3.6, 1.1)
  const [coreX, coreY] = iso(14.2, 1.6)
  b.block(coreX - 15, coreY - 7, 30, 7, hull[3]!)
  b.block(coreX - 13, coreY - 50, 26, 6, hull[3]!)
  for (const [from, to] of [[0, 1.6], [3.4, 7.2], [9, 13], [14.8, 17]] as const) make.wallX(from, to, 5, 0.4)
}

function drawFront(b: Brush, p: ShipPalette) {
  const { hull } = p
  const make = builder(b, p)
  make.wallY(0, 7, 12, 1.1)
  for (const [from, to] of [[0, 1.6], [3.4, 7.2], [9, 13], [14.8, 17]] as const) make.wallX(from, to, 7, 1.1)
  make.shelf(0.1, 7.2, 1.5)
  make.shelf(3.4, 7.2, 1.5)
  for (const desk of deskList(p)) if (desk.layer === 'over') make.desk(desk)
  make.wallY(5, 7.4, 12, 0.8)
  make.wallY(11.5, 7.4, 12, 0.8)
  make.wallY(17.2, 8.2, 12, 0.8)
  // The plant, the crates and the scanner.
  const [plantX, plantY] = iso(1, 11)
  b.block(plantX - 1, plantY - 8, 10, 8, '#c98a5c')
  for (const [x, y, w, h] of [[-3, -16, 5, 7], [1, -22, 6, 13], [6, -17, 6, 8]] as const) {
    b.rect(plantX + x - 1, plantY + y - 1, w + 2, h + 2, OUTLINE)
    b.rect(plantX + x, plantY + y, w, h, '#38b764')
    b.rect(plantX + x, plantY + y, 2, h, '#7fe08a')
  }
  const [crateX, crateY] = iso(5.9, 11)
  for (const [x, y, c] of [[0, 0, '#b36b3a'], [17, 0, '#41729f'], [8, -15, '#8a7350']] as const) {
    b.block(crateX - 10 + x, crateY - 12 + y, 15, 13, c)
    b.rect(crateX - 10 + x, crateY - 7 + y, 15, 2, darker(c, 0.4))
    b.rect(crateX - 4 + x, crateY - 8 + y, 3, 4, hull[6]!)
  }
  const [scanX, scanY] = iso(12.9, 11.1)
  b.block(scanX - 12, scanY - 9, 24, 9, hull[6]!)
  b.rect(scanX - 10, scanY - 6, 20, 2, VIOLET)
  b.block(scanX - 6, scanY - 25, 11, 11, '#ff9f45')
  b.rect(scanX - 4, scanY - 23, 3, 3, '#ffe0b0')
}

function drawHologram({ ctx, rect, ellipse }: Brush, p: ShipPalette, [x, y]: Point, c: string, w: number, t: number) {
  for (let i = 0; i < 22; i += 1) {
    ctx.globalAlpha = (0.1 + 0.012 * i) * (0.85 + 0.15 * Math.sin(t * 3 + i))
    rect(x - w / 2 + 6 - i * 0.2, y - 16 - i, w - 10 + i * 0.4, 1, c)
  }
  ctx.globalAlpha = 1
  const bob = Math.round(Math.sin(t * 1.6))
  ellipse(x, y - 29 + bob, 7, 7, darker(c, 0.45))
  ellipse(x - 1, y - 30 + bob, 5, 5, c)
  rect(x - 3, y - 33 + bob, 3, 1, lighter(c, 0.6))
  ;[GOLD, '#ff9f45', '#ff7ac6'].forEach((moon, k) => {
    const a = t * 1.4 + k * 2.1
    rect(x + Math.cos(a) * 14 - 1, y - 29 + Math.sin(a) * 4, 2, 2, moon)
  })
  ellipse(x, y - 8, w / 2, 6, OUTLINE)
  ellipse(x, y - 9, w / 2 - 1, 5, p.hull[6]!)
  ellipse(x, y - 9, w / 2 - 4, 3, c)
  rect(x - w / 2 + 6, y - 4, w - 12, 5, p.hull[2]!)
}

function drawFlames({ rect }: Brush, accent: string, t: number) {
  const mid = lighter(accent, 0.3)
  ENGINES.forEach((y, k) => {
    for (let i = 0; i < 26; i += 1) {
      if (i >= 17 && (i + Math.floor(t * 12)) % 2 === 0) continue
      const [fx, fy] = iso(-2.75 - i * (0.12 + 0.02 * Math.sin(t * 9 + k)), y, -1)
      const h = Math.max(1, 9 * (1 - i / 26) + Math.sin(t * 17 + i * 1.7 + k) * 1.5)
      rect(fx - 1, fy - h / 2 - 1, 3, h, i < 6 ? '#f4fff6' : i < 14 ? mid : accent)
    }
  })
}

function drawReactor({ ctx, rect }: Brush, p: ShipPalette, t: number) {
  const [x, y] = iso(14.2, 1.6)
  const h = 50
  ctx.globalAlpha = 0.22 + 0.1 * Math.sin(t * 2.4)
  rect(x - 11, y - h + 7, 22, h - 14, SHIELD_BLUE)
  ctx.globalAlpha = 1
  rect(x - 5, y - h + 7, 10, h - 14, SHIELD_BLUE)
  rect(x - 2, y - h + 7, 4, h - 14, lighter(SHIELD_BLUE, 0.7))
  for (let i = 0; i < 3; i += 1) {
    const ring = y - h + 9 + ((i * 12 + t * 9) % 34)
    rect(x - 13, ring, 26, 2, p.hull[6]!)
    rect(x - 13, ring + 2, 26, 1, p.hull[4]!)
  }
}

function drawScanner({ ctx, rect }: Brush, p: ShipPalette, t: number) {
  const [x, y] = iso(12.9, 11.1)
  ctx.globalAlpha = 0.18
  rect(x - 10, y - 32, 20, 23, VIOLET)
  ctx.globalAlpha = 1
  rect(x - 14, y - 27 + Math.round((Math.sin(t * 2) + 1) * 7), 28, 2, '#d8c2ff')
  rect(x - 11, y - 34, 22, 2, p.hull[5]!)
}

export interface ShipArt {
  readonly back: HTMLCanvasElement
  readonly front: HTMLCanvasElement
}

/** Null when the browser gives no 2D context. */
export function buildShip(p: ShipPalette): ShipArt | null {
  const back = createCanvas(ART_W, ART_H)
  const front = createCanvas(ART_W, ART_H)
  const under = back.getContext('2d')
  const over = front.getContext('2d')
  if (under === null || over === null) return null
  drawBack(createBrush(under), p)
  drawFront(createBrush(over), p)
  return { back, front }
}

/** What moves on the ship itself: flames, lamps, screens, holograms. It claims nothing about a session. `t` in seconds. */
export function drawLive(b: Brush, p: ShipPalette, layer: LiveLayer, t: number): void {
  if (layer === 'under') {
    drawFlames(b, p.accent, t)
    drawHologram(b, p, iso(7, 3.6), GOLD, 42, t)
    drawReactor(b, p, t)
    quad(b, lampOf(1 + (Math.floor(t * 5) % 8) * 2), '#f4fff6', null)
  }
  if (layer === 'over') {
    drawScanner(b, p, t)
    for (let x = 2; x < 16; x += 1.5) {
      const [lx, ly] = iso(x, 13, -0.5)
      b.rect(lx - 3, ly - 1, 6, 4, OUTLINE)
      b.rect(lx - 2, ly, 4, 2, Math.floor(t * 2 + x) % 4 ? p.accent : BLUE)
    }
  }
  if (layer === 'bridge') drawHologram(b, p, iso(20, 8.6), p.accent, 40, t)
  for (const { x, y, screen, layer: at } of deskList(p)) {
    if (at !== layer) continue
    const n = Math.floor(t * 1.5 + x)
    for (let i = 0; i < 3; i += 1) b.line(iso(x + 0.5, y + 0.32, 1.45 - i * 0.22), iso(x + 0.8 + (((i + n) * 7) % 4) * 0.14, y + 0.32, 1.45 - i * 0.22), screen)
  }
}
