import { OUTLINE, createBrush } from '../art/brush'
import { ART_H, ART_W, buildShip, drawLive, iso, type ShipArt } from '../art/cruiser'
import { FEET, RING_H, RING_W, createRings, createSprites, type CrewPose, type SpriteSource } from '../art/crew'
import type { ShipPalette } from '../art/palette'
import { createShuttles, drawShuttle } from '../art/shuttle'
import type { Actor } from '../model/crew-sim'
import { HOURGLASS } from './labels'

// One frame of the ship on its canvas, in art pixels (ALY-325 AC-01). The upper rooms stand behind the front layer, the lower rooms
// before it, and the bridge last, each from the back to the front.

/** Left of this the floor is rooms, right of it the bridge. */
const BRIDGE_X = 17.2
/** Above this row the floor lies behind the front layer. */
const FRONT_Y = 7
/** Who stands before the hologram of the bridge. */
const HOLOGRAM_DEPTH = 28.4
const FADED = 0.28
const PICK = '#ffffff'
const SAND = '#e6c58a'
const FRAMES_PER_S: Record<CrewPose, number> = { walk: 8, idle: 2, call: 4, work: 5, cheer: 5 }
const BLINK_EVERY_S = 3.7
const BLINK_S = 0.14

export interface PaintInput {
  actors: readonly Actor[]
  /** Seconds, for what moves on its own; still under reduced motion. */
  t: number
  still: boolean
  /** The team in front; the others fade. */
  highlight: string | null
  /** The actor with the arrow. */
  picked: string | null
  /** The shuttle on its way, 0 to 1, and whose it is; null while there is none at all. */
  shuttle: { k: number; colour: number | null } | null
}

export interface Painter {
  setPalette(palette: ShipPalette): boolean
  paint(input: PaintInput): void
}

/** Null when the browser gives no 2D context. */
export function createPainter(canvas: HTMLCanvasElement): Painter | null {
  canvas.width = ART_W
  canvas.height = ART_H
  const ctx = canvas.getContext('2d')
  if (ctx === null) return null
  const brush = createBrush(ctx)
  let palette: ShipPalette | null = null
  let art: ShipArt | null = null
  let sprites: SpriteSource | null = null
  let rings: HTMLCanvasElement[] = []
  let shuttles: ReturnType<typeof createShuttles> | null = null

  /** A command is running: seven pixels wide, the sand runs. */
  function hourglass(x: number, y: number, step: number) {
    brush.rect(x - 1, y - 1, 9, 11, OUTLINE)
    brush.rect(x, y, 7, 1, PICK)
    brush.rect(x, y + 8, 7, 1, PICK)
    for (let i = 0; i < 3; i += 1) {
      brush.rect(x + 1 + i, y + 1 + i, 5 - i * 2, 1, i < step ? OUTLINE : SAND)
      brush.rect(x + 1 + i, y + 7 - i, 5 - i * 2, 1, i <= step ? SAND : OUTLINE)
    }
  }

  function person(actor: Actor, { t, still, highlight, picked }: PaintInput, source: SpriteSource) {
    const [x, y] = iso(actor.x, actor.y)
    const moment = t + actor.seed
    const frame = still ? 1 : Math.floor(moment * FRAMES_PER_S[actor.pose])
    const blink = !still && (t + actor.seed * 3) % BLINK_EVERY_S < BLINK_S
    ctx.globalAlpha = actor.alpha * (highlight === null || highlight === actor.runId ? 1 : FADED)
    ctx.drawImage(rings[actor.colour], x - RING_W / 2, y - RING_H / 2)
    const image = source({ look: actor.look, colour: actor.colour, face: actor.face, pose: actor.pose, frame, blink })
    if (actor.left && actor.pose === 'walk') {
      ctx.save()
      ctx.translate(x * 2, 0)
      ctx.scale(-1, 1)
      ctx.drawImage(image, x - FEET.x, y - FEET.y)
      ctx.restore()
    } else ctx.drawImage(image, x - FEET.x, y - FEET.y)
    ctx.globalAlpha = 1
    if (actor.command?.state === 'running' && actor.doing === 'working' && (highlight === null || highlight === actor.runId)) hourglass(x + HOURGLASS.x + 1, y + HOURGLASS.y + 1, still ? 0 : Math.floor(t * 2) % 3)
    if (picked !== actor.id) return
    const top = y - 64 - (still ? 0 : Math.floor(t * 4) % 2)
    brush.rect(x - 5, top - 1, 10, 8, OUTLINE)
    for (let i = 0; i < 4; i += 1) brush.rect(x - 4 + i, top + i, 8 - i * 2, 1, PICK)
  }

  return {
    setPalette(next) {
      if (palette?.key === next.key) return true
      art = buildShip(next)
      palette = next
      sprites = createSprites(next)
      rings = createRings(next)
      shuttles = createShuttles(next)
      return art !== null
    },
    paint(input) {
      if (palette === null || art === null || sprites === null) return
      const colours = palette
      const source = sprites
      const { t } = input
      const people = [...input.actors].sort((a, b) => a.x + a.y - b.x - b.y)
      const put = (actor: Actor) => person(actor, input, source)
      ctx.clearRect(0, 0, ART_W, ART_H)
      ctx.drawImage(art.back, 0, 0)
      drawLive(brush, colours, 'under', t)
      for (const one of people) if (one.x <= BRIDGE_X && one.y < FRONT_Y) put(one)
      ctx.drawImage(art.front, 0, 0)
      drawLive(brush, colours, 'over', t)
      for (const one of people) if (one.x <= BRIDGE_X && one.y >= FRONT_Y) put(one)
      const shuttle = input.shuttle === null ? null : shuttles?.(input.shuttle.colour)
      if (input.shuttle !== null && shuttle != null) drawShuttle(ctx, shuttle, input.shuttle.k, input.still ? 0 : t)
      let hologram = false
      for (const one of people) {
        if (one.x <= BRIDGE_X) continue
        if (!hologram && one.x + one.y > HOLOGRAM_DEPTH) {
          drawLive(brush, colours, 'bridge', t)
          hologram = true
        }
        put(one)
      }
      if (!hologram) drawLive(brush, colours, 'bridge', t)
    },
  }
}

/** The stars behind the ship, one drawing per size and theme, at half the pixels like the rest of the art. */
export function paintStars(canvas: HTMLCanvasElement, w: number, h: number, palette: ShipPalette): void {
  canvas.width = Math.max(1, Math.floor(w / 2))
  canvas.height = Math.max(1, Math.floor(h / 2))
  const ctx = canvas.getContext('2d')
  if (ctx === null) return
  const { rect } = createBrush(ctx)
  let seed = 7
  const random = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  for (let i = 0; i < (w * h) / 2600; i += 1) rect(Math.floor(random() * canvas.width), Math.floor(random() * canvas.height), 1, 1, random() < 0.2 ? palette.star[1] : palette.star[0])
}

