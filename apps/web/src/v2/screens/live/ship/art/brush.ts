// The drawing tools of the ship (ALY-325): whole pixels only, on a plain 2D canvas. Colours are `#rrggbb`.
export type Point = readonly [x: number, y: number]
type Fill = string | ((x: number, y: number) => string)

export const OUTLINE = '#05080a'

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const toHex = (values: number[]) => `#${values.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`

export function mix(a: string, b: string, t: number): string {
  const to = channels(b)
  return toHex(channels(a).map((v, i) => v + (to[i]! - v) * t))
}
export const darker = (c: string, t = 0.35) => mix(c, '#04070a', t)
export const lighter = (c: string, t = 0.35) => mix(c, '#ffffff', t)

export function createCanvas(w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  return canvas
}

export interface Brush {
  readonly ctx: CanvasRenderingContext2D
  rect(x: number, y: number, w: number, h: number, c: string): void
  poly(points: readonly Point[], fill: Fill): void
  line(from: Point, to: Point, c: string, width?: number): void
  loop(points: readonly Point[], c: string, width?: number): void
  ellipse(cx: number, cy: number, rx: number, ry: number, c: string): void
  /** An outlined box with a lit top and a dark right edge. */
  block(x: number, y: number, w: number, h: number, c: string): void
}

export function createBrush(ctx: CanvasRenderingContext2D): Brush {
  const rect: Brush['rect'] = (x, y, w, h, c) => {
    ctx.fillStyle = c
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h))
  }
  const poly: Brush['poly'] = (points, fill) => {
    const ys = points.map((p) => p[1])
    for (let y = Math.floor(Math.min(...ys)); y <= Math.ceil(Math.max(...ys)); y += 1) {
      const mid = y + 0.5
      const cuts: number[] = []
      points.forEach(([ax, ay], i) => {
        const [bx, by] = points[(i + 1) % points.length]!
        if ((ay <= mid && by > mid) || (by <= mid && ay > mid)) cuts.push(ax + ((mid - ay) * (bx - ax)) / (by - ay))
      })
      cuts.sort((a, b) => a - b)
      for (let i = 0; i + 1 < cuts.length; i += 2) {
        const from = Math.round(cuts[i]!)
        const to = Math.round(cuts[i + 1]!)
        if (typeof fill === 'string') {
          if (to > from) rect(from, y, to - from, 1, fill)
        } else for (let x = from; x < to; x += 1) rect(x, y, 1, 1, fill(x, y))
      }
    }
  }
  const line: Brush['line'] = ([ax, ay], [bx, by], c, width = 1) => {
    const dx = Math.abs(bx - ax)
    const dy = -Math.abs(by - ay)
    const sx = ax < bx ? 1 : -1
    const sy = ay < by ? 1 : -1
    let x = ax
    let y = ay
    let error = dx + dy
    for (;;) {
      rect(x, y, width, width, c)
      if (x === bx && y === by) return
      const twice = 2 * error
      if (twice >= dy) {
        error += dy
        x += sx
      }
      if (twice <= dx) {
        error += dx
        y += sy
      }
    }
  }
  return {
    ctx,
    rect,
    poly,
    line,
    loop: (points, c, width) => points.forEach((p, i) => line(p, points[(i + 1) % points.length]!, c, width)),
    ellipse(cx, cy, rx, ry, c) {
      for (let y = -Math.ceil(ry); y <= ry; y += 1) {
        const w = Math.round(rx * Math.sqrt(Math.max(0, 1 - (y / ry) ** 2)))
        if (w > 0) rect(cx - w, cy + y, w * 2, 1, c)
      }
    },
    block(x, y, w, h, c) {
      rect(x - 1, y - 1, w + 2, h + 2, OUTLINE)
      rect(x, y, w, h, c)
      rect(x, y, w, 1, lighter(c, 0.3))
      rect(x + w - 1, y + 1, 1, h - 1, darker(c))
    },
  }
}
